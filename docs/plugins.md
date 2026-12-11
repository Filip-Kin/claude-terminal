# Plug-ins

A plug-in adds tools, routes, chat cards and widgets to the chat app (/app) without changing this
repo. API version 1. Code: `plugins.ts` (server), `app/pluginhost.tsx` and `app/plugin-api.ts`
(front end), `app/build.ts` (bundling). Example: `plugin-fixtures/echo`.

## Where plug-ins load from

- `<repo>/plugins/` (first-party plug-ins)
- Every folder in config.json `pluginDirs`. A folder can be one plug-in or a repo with several,
  one level down.
- `pluginsDisabled: ["id"]` skips a plug-in. `plugins: { "<id>": {...} }` is its config (`ctx.config`).
- Guest containers load only plug-ins with `"guests": true`.

The server loads plug-ins at start. The front end bundles them at `bun run build:app`. A new or
changed plug-in needs both: rebuild, then restart.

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
  `/app/api/upload` and send the path.
- `done` is set after submit or cancel, and on a reloaded chat: render read-only then.
- A card replaces the plain tool card for one of the plug-in's own tools.
- A render error shows one line in the card; the chat keeps working.

## Trust

A plug-in runs in the server process with the same rights as the core. Only the owner of an
install adds plug-in folders.
