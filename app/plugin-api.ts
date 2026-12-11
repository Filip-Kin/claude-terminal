// app/plugin-api.ts
// The front-end half of a plug-in (its app.tsx) default-exports defineAppPlugin({...}). app/build.ts
// bundles every plug-in's app.tsx into the chat app as its own lazy chunk; a plug-in imports this
// file as "@ct/plugin-api" and React as "react" (both resolve to this repo's copies at build time).
//
// Slots in api 1:
//   widgets  a card shown by show_widget or a plug-in tool (ctx.showWidget); submit() returns data
//            to Claude as the tool result
//   cards    a card that replaces the raw tool card for one of the plug-in's own tools
import type React from "react";

export type WidgetResult = { data: unknown } | { cancelled: true };

export type Host = {
  conversationId: string | null;
  // fetch against this server; a plug-in's own routes live under /app/api/p/<id>/
  api: (path: string, init?: RequestInit) => Promise<Response>;
  // URL that serves a file on this box (an absolute path or one relative to the chat folder)
  fileUrl: (path: string) => string;
};

export type WidgetProps = {
  props: Record<string, unknown>;
  title?: string;
  done?: WidgetResult; // set once submitted or cancelled: render read-only
  submit: (data: unknown) => Promise<void>; // rejects with the server's reason
  cancel: () => Promise<void>;
  host: Host;
};

export type ToolCardProps = {
  tool: string; // the tool name without the mcp__plugin-<id>__ prefix
  input: unknown;
  result?: unknown;
  resultText?: string;
  isError?: boolean;
  running: boolean;
  host: Host;
};

export type AppPlugin = {
  widgets?: Record<string, React.ComponentType<WidgetProps>>;
  cards?: Record<string, React.ComponentType<ToolCardProps>>;
};

export function defineAppPlugin(p: AppPlugin): AppPlugin { return p; }
