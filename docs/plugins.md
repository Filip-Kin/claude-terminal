# Plug-ins

A plug-in changes the chat app (/app) without changing this repo. API version 1. Code: `plugins.ts`
(server), `app/pluginhost.tsx` and `app/plugin-api.ts` (front end).
Examples: `plugin-fixtures/echo` (every slot), `plugin-fixtures/fake-llm` (a model provider),
`plugins/sign-pdf` (a real one).
`plugins/phone`: phone-connected messages and a turn lock over adb. Needs `<stateDir>/phone/settings.json`
`{"laptop": "user@host", "serial": "..."}`; `plugins/phone/phone.ts` is the shell command.

| Slot | Where | What it adds |
|---|---|---|
| tools | server.ts `ctx.tool` | MCP tools for Claude |
| widgets | plugin.json + app.tsx `widgets` | a chat card that returns data as a tool result |
| cards | app.tsx `cards` | a card for one of the plug-in's tools |
| routes | server.ts `ctx.route` | `/app/api/p/<id>/*` |
| prompt | server.ts `ctx.prompt` | system prompt lines |
| hooks | server.ts `ctx.hooks.preToolUse/postToolUse` | refuse, rewrite or watch tool calls; a gate can show a widget and wait |
| providers | server.ts `ctx.provider` | another model family (Codex) |
| collectors | collector.ts | usage rows, run by the collector timer |
| panels | app.tsx `panels` | a window beside the chat, opened from the sidebar |
| themes, shells | plugin.json `themes` + styles.css + app.tsx `shells` | a theme; a shell wraps the whole app while it is on |
| composer | app.tsx `composer` | buttons in the composer, a rewrite of each prompt |
| settings | app.tsx `settings` | a section in Settings |
| viewers | app.tsx `viewers` | opens a local file link in a panel |
| terminal | overlay.js | script appended to the terminal overlay |

## Where plug-ins load from

- `<repo>/plugins/` (first-party plug-ins)
- Every folder in config.json `pluginDirs`. A folder can be one plug-in or a repo with several,
  one level down.
- Settings > Plug-ins: a git URL (https://, git@, ssh:// or file://) is cloned into
  `<stateDir>/claude-terminal-plugins/_installed/<id>`. Update, Remove and the on/off switch work there.
- `pluginsDisabled: ["id"]` in config, or the Settings switch, turns a plug-in off.
  `plugins: { "<id>": {...} }` is its config (`ctx.config`).

Guests install their own plug-ins from Settings. Each guest's plug-ins run in that guest's own server,
in their container, with their rights, like code they run in their terminal. Of the repo and config
plug-ins a guest gets only those marked `"guests": true`.

Every install, update, removal or switch reloads all plug-ins in place: no restart and no app
rebuild. The server compiles each `app.tsx` to one ES module (`/app/api/p-asset/<id>/app-<hash>.js`)
that uses the page's own React, so a plug-in needs no node_modules for its front end. Running chats keep
the tools they started with until their next turn start.

## Folder

```
<id>/
  plugin.json
  server.ts     tools, routes, prompt lines
  app.tsx       widgets and tool cards
  styles.css    appended to the app stylesheet
  overlay.js    appended to the terminal overlay (/_ct/overlay.js)
```

```json
{
  "id": "sign-pdf",
  "name": "Sign PDF",
  "version": "1.0.0",
  "api": 1,
  "guests": false,
  "mcp": { "pdf": { "command": "bun", "args": ["run", "${dir}/mcp.ts"] } },
  "widgets": { "signature-pad": { "description": "Signature pad over a PDF page; returns {png, page, x, y, w}.", "props": { "path": "the PDF" } } }
}
```

## server.ts

```ts
import type { PluginCtx } from "<repo>/plugins"; // type only, erased at run time

export default function (ctx: PluginCtx) {
  ctx.prompt("- sign_pdf: sign a PDF with the person's signature.");
  ctx.tool("sign_pdf", "Sign a PDF", { path: ctx.z.string() }, async (args, call) => {
    const r = await call.showWidget("signature-pad", { path: args.path }, "Sign PDF");
    if ("cancelled" in r) return "cancelled";
    return `signed: ${JSON.stringify(r.data)}`;
  });
  ctx.route("GET", "status", () => Response.json({ ok: true })); // /app/api/p/sign-pdf/status
}
```

- A tool is `mcp__plugin-<id>__<name>`. A manifest MCP server is `mcp__plugin-<id>-<name>__*`.
- `call.showWidget` waits for the person, the same way ask_user does. The chat shows the card; a
  push notification goes out when no one has the chat open.
- Claude can also open a widget itself: `mcp__app-ui__show_widget {plugin, widget, props, title}`.
  The system prompt lists every widget from the manifests.
- A thrown error in a tool or route goes back as an error line and is logged `[plugin <id>]`.
  A plug-in that throws while loading is turned off and listed at `GET /app/api/plugins`.

## app.tsx

```tsx
import React from "react";
import { defineAppPlugin, type WidgetProps, type ToolCardProps } from "@ct/plugin-api";

function Pad({ props, done, submit, cancel, host }: WidgetProps) { /* ... */ }
function SignCard({ input, resultText, running }: ToolCardProps) { /* ... */ }

export default defineAppPlugin({ widgets: { "signature-pad": Pad }, cards: { sign_pdf: SignCard } });
```

- `submit(data)` sends JSON (1 MB at most) back as the tool result. Upload files with
  `host.attach(file)`, or POST the raw file body to `/app/api/upload?name=<file name>&id=<chat id>`
  (up to 1 GB, streamed to disk; a multipart form is refused), and send the path.
- `done` is set after submit or cancel, and on a reloaded chat: render read-only then.
- A card replaces the plain tool card for one of the plug-in's own tools.
- A render error shows one line in the card; the chat keeps working.

## Hooks

```ts
ctx.hooks.preToolUse("^mcp__google__gmail_send$", async (ev, call) => {
  const r = await call.showWidget("compose", { draft: ev.input }, "Email");
  if ("cancelled" in r) return { decision: "deny", reason: "Not sent" };
  return { decision: "allow", input: r.data as Record<string, unknown> };
}, { failClosed: true, timeoutSec: 900 });
```

`failClosed` refuses the tool when the hook throws. Without it a failing hook lets the call through.

## Providers

`ctx.provider({ id, label, models, owns, query, plans? })`: another model family. Example:
`plugins/gemini` (see [gemini.md](gemini.md)). `id` cannot be `claude`, and it must equal the plug-in's
folder id: the usage collector keys the provider's pot by that folder name. So a plug-in has one
provider. A call with another id, or a second call, fails that plug-in's load with one line in its status.

| Member | What it does |
|---|---|
| `models(home?)` | `[{id, label, icon?, description?, efforts?, effort?}]` (below) that plan can use; `[]` when not signed in. Ids must not start with `claude-` (usage pages read that as Claude). No page waits on it: the core keeps the last answer and the client asks again. Time out the CLI yourself and log why |
| `owns(model)` | true for every id this provider runs, the ones `models()` no longer lists included: a saved chat opens by it |
| `startupCommands(cwd)` | optional; the commands the engine would run by itself for a chat in `cwd` (folder hooks, folder MCP servers), as `{hash, commands}`, or null. See Permissions |
| `query({ prompt, options })` | one chat, as below |
| `icon` | optional; the provider's mark. A model's own `icon` (in `models()`) is its maker's mark; without one it takes the provider's. Inline SVG, one colour, `viewBox` set and `xmlns="http://www.w3.org/2000/svg"`: the page uses it as a mask and paints it in the text colour, so its own colours and scripts do nothing. |
| `plans` | optional; absent means one login and no plan selector |
| `rewind` | optional; the history can be cut at a message (`options.resumeSessionAt`, `forkSession`, see Edit and Delete). Without it Edit and Delete are hidden and refused |
| `cut(sessionId)` | with `rewind`: Delete stopped this chat and cut its transcript; the next `query` that resumes it continues from what the transcript holds now |

One row of the model menu is one `models()` entry. A model with reasoning levels carries
`efforts: [{id, label, model}]` and `effort` (the default level's id); the menu shows one row and an
Effort box beside it. `model` is the id that runs that level: it is the chat's choice, what `query`
and `setModel` get, and what the transcript records. An engine that takes the level as a separate
argument encodes it in that id (say `codex-x@high`), splits it in `query`, and writes the plain model
id to the transcript; `owns` accepts both forms. A change of level applies from the next turn, so
`setModel` must switch a live session or the query must restart it.

`query` returns an async iterable of Agent SDK messages plus `close()` (and optional `interrupt()`,
`setModel()`, `inject(text)`: a message in front of the running turn's next model call, true once the model has it; without it a trigger waits for the turn to end):

- `system` / `init` with `session_id` first
- text as `stream_event` deltas (`message_start`, `content_block_start`, `content_block_delta`,
  `content_block_stop`); the chat renders text from these, not from the `assistant` message
- `assistant` messages carry `tool_use` blocks; `user` messages carry `tool_result` blocks
- `result` ends each turn; optional `context: {used, max}` when `usage` sums several model calls
- an error is an `assistant` message with `model: "<synthetic>"` and one line of text. A dead login
  adds `error: "authentication_failed"`: a chat on a connected plan then shows the sign-in card. A
  used-up plan adds `limit: {resetsAt}` (unix ms, or null when unknown), on the transcript row too: the
  chat shows Claude's limit notice and the turn is sent again at the reset
- the core sends `/compact` (the button) as a message without `origin`; a typed one arrives with the app's hidden
  blocks around it. The engine compacts and sends `system` / `status` with `status: "compacting"`, then
  `system` / `compact_boundary` with `compact_metadata: {trigger, pre_tokens?, post_tokens?, duration_ms?}`
  (transcript row: `compactMetadata`, camelCase), or `status` with `compact_result: "failed", compact_error`
- a subagent is a `tool_use` named `Agent` (`{description, subagent_type, prompt}`) whose result starts
  `Async agent launched`, then `system` / `task_progress` and `task_notification` messages with its
  `tool_use_id`. Its own calls stay out of the chat: its transcript goes to
  `<project>/<session>/subagents/agent-<id>.jsonl` with `agent-<id>.meta.json`
  (`{agentType, description, toolUseId}`), without `usage` when the main transcript counts it. The end is
  also a transcript row holding a `<task-notification>` block (`plugins/gemini/subagents.ts`)

`options`: `cwd`, `model`, `resume`, `sessionId`, `systemPrompt` (append it natively), `mcpServers`
(stdio and http only: the app's own tools arrive as loopback http servers `app-ui` and `plugin-<id>`
with a bearer header, from `mcp-bridge.ts`; a question can wait for hours, so raise the CLI's tool
timeout), `env` (includes `plans.env(planHome)`), `transcriptDir`, `planHome`,
`skills` (`[{name, dir}]`, below).

Write the transcript to `options.transcriptDir/<project>/<session id>.jsonl` in Claude Code's JSONL
format (`type: user|assistant`, `message`, `sessionId`, `cwd`, `timestamp`, `uuid`). Put the model id
in `message.model` and the turn's counts in `message.usage` (`input_tokens` without cached,
`output_tokens`, `cache_read_input_tokens`). The chat list, reopening, search and delete read it
there. So do the usage collectors, which find the folder through `pluginStateRoot(config)`
(providers.ts): the server writes to the same root. A saved chat keeps its provider. A plug-in implements nothing for a change of provider (below).

### Edit and Delete

Edit calls `query` with `resume` (the old session), `forkSession: true` and `resumeSessionAt` (the uuid
of the last transcript row to keep). The provider answers under a new session id (in `init`), with a new
transcript that starts with the kept rows; the old session and file stay as they are. A copied row holds
its counts in `copiedUsage` instead of `message.usage`, since the collectors counted them already. An edit
of the first message is a plain new session. Delete cuts the transcript in place and calls `cut`.

An edit also puts files back, as for Claude. The core does that (`provider-checkpoints.ts`): each `Write`
or `Edit` call that `approve` lets through saves the file (50 MB at most) as it was before that turn, in
`claude-app-checkpoints/` beside the app's other state, for 30 days. What a shell command changes is not
put back, the same as in Claude. Delete leaves files alone.

### A new provider id

The plug-in is enough to chat. Usage and billing also know provider ids in core, so a new id (say
`acme`) needs these in the same change:

| Where | What | Without it |
|---|---|---|
| `billing.ts` `PROVIDER_KEYS` | the id, so `subscriptionUsd.acme` is a price schedule | the key is unknown: nothing is billed for it, one log line, one line on the usage page |
| `providers.ts` `providerOfModel`, `LABELS` | the id prefixes of its models, and its name. Used for external peers' rows, which carry no provider | peers' rows read "Other"; a label is the id with a capital |
| `model-weights.ts` | a weight per model (list output price / Sonnet 5's) and a family rule in `family()` | every model weighs 1.0 |
| `plans.sharedInGuests` | `true` only if the shared plan is meant to work in a guest container | a guest has no shared plan and connects their own |

### Changing provider

Picking another provider's model (Claude counts as one) in an open chat offers a new chat on it; the
old one stays as it is. `POST /app/api/handoff {id, model}` (`provider-handoff.ts`) makes it, in the
same folder under the same title, and refuses while an answer runs. It shows the copied turns,
marked "Copied" and without Edit or Delete. Its first message carries them to the engine inside
`<prior-conversation from="<source id>">`, which every reader hides and which records in the
transcript where the chat came from: user and assistant text, one line per tool call, no tool results,
images as a note. Over 400,000 characters the oldest turns are left out, with a line that says so.
Nothing is sent by itself and nothing is written for the source provider; the copy is input of the new
chat's first turn. A turn that fails sends it again with the next message. The other direct routes
(`/app/api/model`, `/app/api/start` on an existing chat) still answer "Model from another provider:
new chat needed".

### Instructions and memory

A plug-in implements nothing for this: it is all in `options.systemPrompt` and `approve`
(`provider-instructions.ts`). `<config>` is `CLAUDE_CONFIG_DIR`, else `~/.claude` (a guest's own).
A provider chat's instructions, in order:

1. the app's chat-UI block and the plug-ins' lines,
2. `<config>/AGENTS.md`, shared by all providers, if present,
3. `<config>/<PROVIDER ID IN CAPITALS>.md` (`GEMINI.md`, `CODEX.md`), if present,
4. the memory block.

In 2 and 3 a line that is only `@path.md` (relative to that file, absolute or `~/`) is replaced by that
file: 3 levels deep, each file once; a missing one is skipped and logged. In all 200,000 characters,
logged when cut. They are read when a chat's process starts, so an edit applies to a new or reopened chat.

Memory is the folder Claude Code uses for the same working folder:
`<config>/projects/<root>/memory/`, `<root>` being the repository root (the main one for a worktree),
else the working folder, every character but letters and digits replaced by `-`
(`autoMemoryDirectory` in `<config>/settings.json` overrides it). The block gives the folder, the text of
`MEMORY.md`, the note format and the index line. Reading and writing files in that folder, and reading
the two instruction files, shows no card; a link that leads out of the folder does. Claude Code's rules
folder and hooks are not carried over.

Claude chats are unchanged, but note what Claude Code does itself: with no project `CLAUDE.md` in the
working folder or above, it reads every `.claude/AGENTS.md` up the tree, so a chat under the home folder
reads `<config>/AGENTS.md` (seen on Haiku; https://code.claude.com/docs/en/memory). Where a project
`CLAUDE.md` exists, add `@AGENTS.md` to `<config>/CLAUDE.md` to have Claude read it too.

### Skills

`options.skills` holds what a Claude chat in that folder has (`provider-claude-config.ts`): `<config>/skills`,
`.claude/skills` of the working folder and each folder above it up to the checkout's root, and the skills of
the enabled Claude plug-ins, without a namespace. The person's own wins over another of the same name. One
turned off in Settings is left out. The provider makes them known to its engine and shows a use as a
`tool_use` named `Skill` with `{skill}`. They are read when a chat's process starts.

### Setup chat

A provider's models follow their own instruction files (above), which do not exist at first. The first
time a person picks a model of a provider with neither `AGENTS.md` nor `<PROVIDER>.md`, a dialog offers
a chat that reads Claude's rules and hooks and writes them. Start and Skip are remembered per provider
(`claude-app-provider-setup.json`); closing the dialog is no answer. Settings > Plans has a Setup button
per provider. The first message is core's template (`provider-setup.ts`); with cards on, that chat alone
writes the two files without one. A plug-in implements nothing. It may set `setupModel: {id, effort?}`
(default: its first model) and `setupLines` (what its engine has or lacks). The job is sorting, so name
a light model.

The chat reads one file. Before it starts, `setup-digest.ts` writes
`claude-app-setup/<provider>-<time>.md` beside the other `claude-app-*` state, from the config folder of
the person who asked (a guest's own): `CLAUDE.md`, what it includes and points to, every `rules/*.md`,
one table row per hook with the script's leading comment (600 characters, no code), and the project rule
folders by path. It is capped at 120,000 bytes and names what was cut. The chat reads it with no card.
Each turn of a setup chat has a budget: 25 tool calls and 10 minutes (`provider-setup.ts`). Past either,
the server interrupts the turn and shows "Setup stopped: over its budget". Calls an engine does not
report (a subagent's inner calls, for one) count only against the time.
Every provider chat is also told that a new rule goes into the shared file when it fits any model, else
into the provider's file.

### Hooks from Claude's settings

The core runs the command hooks of the person's Claude settings for a provider chat, with Claude Code's
own contract (`provider-hooks.ts`): user, project and local settings files and enabled plug-ins, matchers,
`if`, stdin JSON, exit code 2, `async`, `asyncRewake`, `disableAllHooks`. In a guest's container these are the
guest's own. The setup chat runs none. The hooks get `CT_PLAN` set to the provider's id, or the connected
plan's, so the ration of the shared Claude plan does not hold the chat back.

| Event | Where |
|---|---|
| `SessionStart`, `UserPromptSubmit`, `PreCompact` (manual), `PostCompact`, `SessionEnd` | the core alone. Their text for the model comes as `context` on the prompt message: send it with the turn, keep it out of the user row |
| `PreToolUse`, `PostToolUse`, `PostToolUseFailure` | inside `approve` and `done`. `approve` may answer `reason` (for the model), `input` (run the call with it, or refuse) and `context`; `done` may answer `context`. A subagent's call names it in `call.agent` |
| `Stop`, `SubagentStop` | call `options.stop({text, again, agent?})` when the model ends its turn. A string: write it as a user row with `isMeta`, give it to the model and go on in the same turn. The core stops this after 8 in a row |
| `SubagentStart` | `options.agentStart(agent)`: text for the subagent |

A provider that never calls `stop` has no Stop hooks; the rest works without it. Not run: hooks of type
`http`, `mcp_tool`, `prompt` and `agent` (one log line each), and the other events.

### Permissions

Cards are an install option, off by default: `"providerApprovals": "ask"` in the server config turns them
on. With it off, tool calls, folder hooks, hidden or secret reads and reads outside the chat's folder all
run with no card. Either way every tool call goes through `options.approve`, so a plug-in's `preToolUse`
hooks (a `failClosed` one that throws refuses) and `postToolUse` hooks apply.

With cards on, a provider chat never runs tools unasked. Before every tool, subagents' tools included, call
`options.approve({id, name, input, kind})` and run it only on `{allow: true}`; a missing answer is a
refusal. After an allowed tool finished, call `options.done(call, result, failed)`. `name` and `input` are as
Claude Code names them (`Bash` `{command}`, `Write` `{file_path}`, `mcp__<server>__<tool>`), `kind` is
the ACP tool kind.

The core runs the person's Claude hooks and then the plug-in `preToolUse` hooks first (a deny or a
throwing `failClosed` hook refuses, a changed input is the answer's `input`), then allows `read`, `search`, `fetch`, `think` and the app's ask_user and
show_widget. A `read` or `search` whose `file_path` or `path` asks too when it leads outside the chat's
folder, or inside it names something with a hidden part (any name starting with `.`) or a secret-looking
file name (`*.pem`, `*.key`, `*.p12`, `*.kdbx`, `id_rsa*`, `id_ed25519*`, `*token*`, `*secret*`,
`*credential*`, `*.env`, `.netrc`); symlinks are followed. `readRoots` (the provider's own files for the
chat) do not ask; a plain `file:///` URI counts as its path. A `Read` that names no file asks.
Everything else, every other MCP tool included, waits on an Allow / Deny card; an
interrupt, a closed chat or 10 minutes without an answer (`CT_APPROVAL_TIMEOUT_MS`) is Deny.

Commands an engine runs without a tool call cannot pass `approve`. A provider names them in
`startupCommands(cwd)` and calls `options.startup()` before it launches its engine, every turn. The
core shows the "Folder hooks" card and answers with a key (`""` when there is nothing to run) or null
for Deny. Null: launch nothing and end the turn with one line. A key other than the one the running
engine was launched with: restart it. Allow is remembered per chat and `hash`.

### Plans

The core owns the plan records (`plans.json`, field `provider`), their names, the selection
(`$HOME/plan-<provider>`), each chat's choice and the sign-in steps in Settings. A plan "home" is a
directory the core makes per connected plan; `null` is the shared plan, the provider's default login
on this box.

| `plans` member | Contract |
|---|---|
| `signedIn(home)` | sync; is there a login. False for `null` hides "Shared" |
| `signin.start(home)` | `{url, userCode?}` or `{error}`. Settings shows the link and, if given, the code to type there |
| `signin.finish(code)` | paste-back sign-in: the person pastes a code; `{account?}` or `{error}`. The same account signing in again keeps its plan id |
| `signin.status()` | instead of `finish`, for a device code: the core polls every 2 s; `{pending: true}`, then `{account?}` or `{error}`; it gives up after 10 minutes |
| `signin.cancel()` | end a started sign-in |
| `env(home)` | env added to a chat on that plan |
| `sharedInGuests` | optional; absent means no. In a guest container (`GUEST_USER` set) a provider without it has no shared plan: the Plan list holds only the guest's own connected plans |
| `sharedProxy` | optional; guests use the shared plan through the host, with no login in the container ([Shared plan proxy](#shared-plan-proxy)) |
| `problem()` | one short line when the shared login cannot be used; else null. Log the reason |
| `limitGroup(model)` | for a provider with several limits: the group a model draws on |
| `limits(home, model)` | `{fiveHour?, sevenDay?}`, each `{utilization (percent), resetsAt (ISO or null)}`; omit a window the provider lacks |
| `share(plan, model, tokens)` | the points of the plan's limits those tokens took, `{week, fiveHour, margin}` (the true value lies between `/ margin` and `* margin`), or null when not measured; a chat's own share (docs/chats.md). Absent: chats see tokens and totals |

The shared plan of a provider whose `limits` report `sevenDay` is rationed like Claude's weekly track
(`provider-ration.ts`): 0% at the window start to 100% at reset minus 12 h in 6 h blocks, plus the
extra points. The owner's server samples it every 5 minutes into `ration/provider-<id>.json`, which
guests read; `/send` on the shared plan answers 429 while it is spent. Own plans and providers
without a weekly window have no ration.

### Shared plan proxy

For a provider whose login must stay on the host. A guest runs its own engine; only the model API
calls leave the container, and the proxy adds the credential. The guest container is treated as hostile.

`guest server -> Unix socket -> that guest's filter (no network, no token) -> Unix socket -> sender (token, network) -> provider`

| Part | Does |
|---|---|
| Plug-in, `plans.sharedProxy` (host half) | `module` (the proxy half, absolute path), `files` (what it imports from the plug-in), `credential()` returns `{authorization, expiresAt, facts}`, `headers`, `blockHosts`, `engine()`, `guest(link)` |
| Plug-in, proxy half (`export default`) | `upstream` (one https origin), `paths` (the only ones, with their query), `small` (those with a request under 64 KB), `headers`, `admit(request, facts)` (allow-list: the body to send, written again from the checked values), `event(path, event, facts)` and `clean(path, status, answer, facts)` (allow-lists of a streamed and a whole answer), `usage(answer)`, `written(event)`, `limitGroup(model)` |
| Owner's server (`shared-proxy-host.ts`) | on an install with `guestsFile`: makes the folders, writes the current access token every minute, builds the image, and every 10 s starts, checks and replaces the containers |
| Container `ct-shared-proxy-<guest>` (`shared-proxy.ts`) | one per guest: every check, limit and count. `--network none`; it never has the token |
| Container `ct-shared-proxy` (`shared-proxy-send.ts`) | the token, on a network of its own (`ct-shared-proxy-net`). Answers only the filters' sockets, sends only to `upstream` + `paths`, cuts the token out of answers |
| Guest's server (`shared-proxy-guest.ts`) | on when `GUEST_USER` is set and `/run/shared-proxy` is mounted: a loopback forwarder onto the socket (`link.url`) and a loopback HTTPS forward proxy that refuses `blockHosts` to the engine alone (`link.connectProxy`) |

All containers: read-only root, a uid that exists nowhere on the box (sender 64100, filter 64101), no capability, no new privileges, memory, CPU and
process limits, no published port, no docker socket.

config.json `sharedProxy`: `false` turns it off and removes the containers, or `{name, baseImage}`.

Guests have no limit of their own: they and the owner share the one weekly ration, as on Claude.

Folders in `/var/lib/claude-terminal/shared-proxy`:

| Folder | Content | Mounted in |
|---|---|---|
| `guests/<user>/api.sock` | the guest's way in; the folder is made by the guest script and is the guest's identity | that guest (read-only), its filter |
| `send/d/<user>/send.sock` | the filter's way to the sender | that filter (read-only), the sender |
| `token/d/<provider>.json` | current access token; folder 0700 | the sender, read-only |
| `facts/d/<provider>.json` | what `credential()` tells about the login; folder 0700 | the filters and the sender, read-only |
| `control/revoked` | shut-out guests, one per line, written by hand: refused at the next call, the filter is removed within 10 s | the filters, read-only |
| `usage/<user>/<provider>.jsonl`, `.open.json` | one transcript-shaped line per call; the calls that are running | that filter |

Checks in the filter, in order: shut out, rate (240 a minute), `Content-Type` JSON, size known before it
is read (16 MB; 32 MB and 8 calls at once), path, 64 KB for the `small` paths, 300,000 JSON values, `admit`, ration (the owner's bypass does not apply; no
fresh ration state means no call). A call is written down before it is sent, at its input plus 16,000
output tokens, and recorded from its answer, so a killed proxy or a hang-up is still counted, at no less
than was set aside for it. An error of the provider reaches the guest as a fixed line; its own text is in the filter's log.

No network carries the guest's calls, so its VPN, Tailscale or `HTTPS_PROXY` settings do not change
them, and other guests cannot see them. The forward proxy passes the engine's other hosts on through the
guest's own `HTTPS_PROXY` / `ALL_PROXY` (HTTP or SOCKS5) and honours `NO_PROXY`.

Both collectors read the usage files as that guest's shared-plan usage, whatever the guest's own plan
mirror says. The guest's own transcript lines of shared-plan turns are then not counted
(`countedByProxy`).

Not restricted: the sender's outbound network. The sender runs `admit` on each body again, so a filter that
was taken over can send no more than an honest one, but it does get past the limits.

### Codex as a plug-in

| Contract | Codex (names from the runner in brandmcd's fork) |
|---|---|
| `signin.start/status` | `codex login --device-auth` with `CODEX_HOME=<home>`; it prints a link and a code to type there, so `start` returns `{url, userCode}`, and `status` answers `{pending: true}` until the CLI exits, then `{account}` or `{error}` |
| `icon` | the OpenAI mark as SVG (Simple Icons 15 `openai`; 16 dropped it), in the plug-in folder; its models need none of their own |
| plan home | `CODEX_HOME` (`auth.json` inside, mode 0600) |
| `signedIn` | `<home or ~/.codex>/auth.json` exists |
| `env(home)` | `{ CODEX_HOME: home }` |
| `models` | app-server model list |
| `query` | `codex app-server` over stdio; `turn/interrupt` for `interrupt()`; `mcp_servers` config for `options.mcpServers` |
| `limits` | app-server `account/rateLimits/read`: `primary` / `secondary` by `windowDurationMins` 300 = `fiveHour`, 10080 = `sevenDay` |
| usage per turn | app-server `thread/tokenUsage/updated`: difference of `total` across the turn into `message.usage` |
| auth failed | `error: "authentication_failed"` on the synthetic error message |
| permissions | app-server approval requests go to `options.approve`; run it with a policy that asks for every command and patch |

## Collectors

`collector.ts` default-exports `(ctx: CollectorCtx) => void | Promise<void>`; `ctx.db` is the usage
database. It runs every collector tick, in the collector process.

## An install on main plus its own plug-ins

1. Clone this repo; never edit it. Put config in config.json (ignored by git).
2. Put the plug-ins in their own git repo; list its folder in `pluginDirs`.
3. Install `systemd/ct-update.service` and `.timer` with `CT_REPO=<clone>` in /etc/default/ct-update.
   The service user needs `sudo -n systemctl restart claude-terminal.service`.

`bin/ct-update` stages origin/main and the plug-in repos' upstreams in scratch worktrees, loads every
plug-in, builds the app with them and runs plugins.test.ts. Only then, with no chat mid-turn, it
fast-forwards, rebuilds, restarts and checks that the new build is served and every plug-in still loads.
A failure rolls back and notifies (`CT_NOTIFY`, else claude-notify).

## Trust

A plug-in runs in the server process with the same rights as the core. Only the owner of an
install adds plug-in folders.
