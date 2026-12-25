# Gemini

`plugins/gemini/` runs a chat on a Google AI plan through the Antigravity CLI (`agy acp`), with
Gemini's web search. It uses a Google sign-in, not an API key. (Gemini CLI stopped serving Google AI
Pro logins on 2026-06-18.) Checked against agy 1.6.4.

## Setup

1. Install the Antigravity CLI. The plug-in looks for `plugins.gemini.bin` (config.json), then
   `AGY_BIN`, then `agy` on PATH, then `~/.local/bin/agy`.
2. Shared plan (the owner's login): `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --no-browser`.
   The plug-in runs every `agy` with that variable, so a login kept in a desktop keyring is not used.
3. More plans: Settings > Plans > Provider "Gemini".
4. Check: `bun plugins/gemini/live-check.ts` (uses quota).

No binary or no login: no Gemini models in the selector.

## Behaviour

| Item | How |
|---|---|
| Process | one `agy acp` per chat, in the chat's folder; the whole process tree is killed on close |
| Approvals | a `PreToolUse` hook in the chat's gemini dir answers `force_ask`, so every tool asks over `session/request_permission`; the app decides ([plugins.md](plugins.md), Permissions). A tool that completes without asking ends the turn |
| Tools | agy's own (web search, shell, files), the chat's stdio and http MCP servers, and the app's ask_user, widgets and plug-in tools through the loopback bridge |
| App tools timeout | agy gives an MCP call 3 minutes unless `mcp_config.json` says otherwise, so a chat runs on its own gemini dir (`<stateDir>/chats/<id>/.gemini`) with the bridged servers at 24 h |
| App instructions | `_meta.antigravity.systemPrompt.append` on session new and resume |
| Resume | `session/resume`; app id to agy id in `<stateDir>/sessions/`. If it fails, the transcript is sent as context |
| Plan change | same agy session: each plan's gemini dir links `conversations/` and `brain/` of the default one |
| Web search results | ACP sends none: read from agy's log (`brain/<id>/.system_generated/logs/transcript_full.jsonl`) |
| Models | from `session/new`, cached 10 minutes. The plan also serves Claude and GPT models: their ids get an `agy-` prefix |
| Limits | `agy usage --json`; the Gemini group, or the Claude and GPT group for an `agy-` model. The shared plan is rationed on the weekly window |
| Usage | each turn's transcript line holds `input_tokens` (without cache), `output_tokens` (with thinking), `cache_read_input_tokens` |
| Errors | agy's model API error is shown as one line; a 401 offers the plan's sign-in card |

## Plan logins

A login is two files in `<home>/.gemini/antigravity-cli/`: `antigravity-oauth-token-unified` and the
empty `antigravity-oauth-token-unified-session`; agy counts as signed out without both. Each agy runs
with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and an unreachable `DBUS_SESSION_BUS_ADDRESS`. A chat links
the token into its own dir. agy refreshes a token by renaming a new file over it, so the refresh stays
in the chat's dir; the refresh token does not change, so the source login stays valid.

## Permissions per tool (agy 1.6.4)

| Tool | ACP kind | Card |
|---|---|---|
| `read_file` | read | only outside the chat's folder |
| `search_web` | search | no |
| `run_command` | execute | yes |
| `write_file`, `edit_file` | edit | yes |
| `call_mcp_tool` | execute | yes, except ask_user and show_widget |
| `invoke_subagent`, `define_subagent`, `run_workflow`, `manage_task`, `schedule`, `send_message`, `swarm` | other | yes |

agy has no URL fetch tool: a page is read by search or a shell command. A `read_file` outside the
chat's folder asks first (symlinks followed). agy's own files for the chat (MCP tool schemas, bundled
skills, saved tool output) do not. A chat whose folder is the home folder reads all of it without a
card.

## Repository customizations run unasked

agy 1.6.4 runs a repository's own `.agents/hooks.json` commands (and `.agent/`, `_agents/`, `_agent/`,
from the chat's folder up to the repository root) and starts the servers in `.agents/mcp_config.json`
when a chat starts in it. No card and no trust prompt comes first: the permission hook gates the
model's tools, not these. Checked 2026-12-25 against agy 1.6.4: `agy acp` takes no `--settings`,
`enableJsonHooks` and `enabledHooks` in `settings.json` change nothing, no environment variable
exists, and https://antigravity.google/docs/hooks/ names no switch. A workspace hook answering
`allow`, or reusing the name `app-permissions` with `enabled: false`, did not remove the card.
Open a chat only in a repository whose code you would run.

## Guests

`add-guest.sh` mounts `/var/lib/claude-terminal/gemini-shared` read-only at `/gemini-shared`. The host
server copies the owner's token file there (group www-data, 640). A guest can read that token. With no
file, Settings and the model menu show "Shared sign-in missing".

Config (`plugins.gemini`): `bin`, `startTimeoutMs` (60000), `heartbeatMs` (20000), `modelRetries` (2),
`probeTimeoutMs` (10000, the model list), `loginTimeoutMs` (60000), `guestShareDir`, `sharedMount`.

## Not supported

- Edit-and-rerun and Delete from here (an agy session cannot be cut at a message), file rewind, `/compact`, skills.
- A plug-in hook that rewrites a tool's input: agy cannot take the rewrite, so the call is refused.
- agy titles each new conversation with a small extra model call that is not in the turn's usage.
