// app/plugin-api.ts
// The front-end half of a plug-in (its app.tsx) default-exports defineAppPlugin({...}). app/build.ts
// bundles every plug-in's app.tsx into the chat app as its own lazy chunk; a plug-in imports this
// file as "@ct/plugin-api" and React as "react" (both resolve to this repo's copies at build time).
//
// Slots in api 1:
//   widgets   a card shown by show_widget or a plug-in tool (ctx.showWidget); submit() returns data
//             to Claude as the tool result
//   cards     a card that replaces the raw tool card for one of the plug-in's own tools
//   panels    a window: a button in the sidebar foot opens it beside the chat (full screen on a phone)
//   shells    a layout that wraps the whole app while one of the plug-in's themes is active
//             (themes are declared in plugin.json so they apply before the first paint)
//   composer  extra buttons in the composer row, and a rewrite of each prompt before it is sent
//   settings  a section in Settings
//   viewers   opens a local file link in a panel instead of downloading it
import type React from "react";

export type WidgetResult = { data: unknown } | { cancelled: true };

export type Host = {
  conversationId: string | null;
  attach: (file: File) => Promise<void>; // upload into the chat folder and add to the composer
  setComposer: (text: string) => void; // replace the composer text
  send: (text: string) => Promise<void>; // send a turn in the open chat (a new chat when none is open)
  todos: () => unknown; // the latest TodoWrite list of the open chat, or null
  openPanel: (plugin: string, panel: string) => void;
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

export type PanelProps = { host: Host; close: () => void };
export type Panel = { id: string; title: string; icon?: React.ReactNode; component: React.ComponentType<PanelProps> };
export type ShellPanel = { plugin: string; id: string; title: string; icon?: React.ReactNode };
export type ShellProps = { chat: React.ReactNode; host: Host; panels: ShellPanel[]; panel: React.ReactNode | null };
export type ComposerButton = { id: string; label: string; icon?: React.ReactNode; onClick: (host: Host) => void };
export type ViewerProps = { path: string; url: string; host: Host; close: () => void };
export type Viewer = { id: string; title?: string; test: (path: string) => boolean; component: React.ComponentType<ViewerProps> };

export type AppPlugin = {
  widgets?: Record<string, React.ComponentType<WidgetProps>>;
  cards?: Record<string, React.ComponentType<ToolCardProps>>;
  panels?: Panel[];
  shells?: Record<string, React.ComponentType<ShellProps>>; // key: a theme id from plugin.json
  composer?: { buttons?: ComposerButton[]; transformPrompt?: (text: string) => string };
  settings?: React.ComponentType<{ host: Host }>;
  viewers?: Viewer[];
};

export function defineAppPlugin(p: AppPlugin): AppPlugin { return p; }
