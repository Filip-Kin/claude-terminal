# Plug-ins

A plug-in changes the chat app (/app) without changing this repo. API version 1. Code: `plugins.ts`
(server), `app/pluginhost.tsx` and `app/plugin-api.ts` (front end).
Examples: `plugin-fixtures/echo` (every slot), `plugin-fixtures/fake-llm` (a model provider),
`plugins/sign-pdf` (a real one).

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

`ctx.provider({ id, label, models, owns, query })`. `query({ prompt, options })` returns an async
iterable of Agent SDK messages plus `close()` (and optional `interrupt()`, `setModel()`):

- `system` / `init` with `session_id` first
- text as `stream_event` deltas (`message_start`, `content_block_start`, `content_block_delta`,
  `content_block_stop`); the chat renders text from these, not from the `assistant` message
- `assistant` messages carry `tool_use` blocks; `user` messages carry `tool_result` blocks
- `result` ends each turn

Write the transcript to `options.transcriptDir/<project>/<session id>.jsonl` in Claude Code's JSONL
format (`type: user|assistant`, `message`, `sessionId`, `cwd`, `timestamp`, `uuid`). The chat list,
reopening, search and delete read it there; the usage collectors do not. A saved chat keeps its
provider: picking a model from another provider answers "Model from another provider: new chat needed".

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
