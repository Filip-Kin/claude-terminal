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
| Approvals | agy's `PreToolUse` hook in the chat's gemini dir runs `hook-send.ts`, which asks the app over a loopback server (`hook-bridge.ts`, a secret path per chat). The app's answer goes back as `deny` with its reason, which the model reads, or as `force_ask`, with `overwrite` for an input a hook changed; the ACP permission request that follows gets the same answer. With no answer agy asks over ACP and the app decides there. A tool that completes without asking ends the turn |
| Hooks | the person's Claude hooks ([plugins.md](plugins.md), Hooks from Claude's settings). A command agy is told to run in the background (`WaitMsBeforeAsync` 500 or `IsDaemon`) has `run_in_background` in the hook input; the app sets `IsDaemon` on it, without which agy holds the turn open until the command ends. agy's `PostToolUse`, `PreInvocation` (text for the model), `Stop` and a subagent's `SessionStart` and `Stop` reach them over the same bridge |
| Turns agy starts by itself | a background command ended or a `schedule` timer fired after the last turn: no request answers such a turn, so agy's `PreInvocation` and `Stop` hooks tell its start and end. It shows as a turn with no message; its counts come from agy's log. A message sent meanwhile waits for it. While such a command runs the idle sweep leaves the chat open |
| Long messages between agents | agy keeps 49,152 bytes of one, header included, and drops the rest. The app saves a report or brief over 48,000 bytes whole in `brain/<id>/messages/` and sends the first 40,000 with the path and the byte to read on from (`long-message.ts`). A subagent that ends on such a long answer without `send_message` gets a line beside the cut message |
| Tools | agy's own (web search, shell, files), the chat's stdio and http MCP servers, and the app's ask_user, widgets and plug-in tools through the loopback bridge |
| App tools timeout | agy gives an MCP call 3 minutes unless `mcp_config.json` says otherwise, so a chat runs on its own gemini dir (`<stateDir>/chats/<id>/.gemini`) with the bridged servers at 24 h |
| App instructions | `_meta.antigravity.systemPrompt.append` on session new and resume |
| Resume | `session/resume`; app id to agy id in `<stateDir>/sessions/`. If it fails, the transcript is sent as context |
| Edit, Delete | after each turn the transcript gets a row with agy's session and its last step (`history.ts`). An edited chat is a new agy session, forked after the last kept turn (`session/fork` with `_meta.jetbrains.air.fork.messageId`); a cut chat is forked the same way at its next message, under its own id. Without a row (chats from before 2026-12-26) or when agy cannot fork, the kept transcript is sent as context |
| Skills | each skill of `options.skills` is linked into the chat's `config/skills`, where agy finds it, lists it to the model and takes `/<name>`; the person's own agy skills (`~/.gemini/config/skills`) come too. agy loads one by reading its `SKILL.md`, shown as Claude's Skill card with no approval card. agy caps all customizations at 20,000 tokens (its default) |
| Compact | `/compact` and the context ring's button send agy's own `/compact`; the card shows when its log has a new `CHECKPOINT` step. Words after the command steer the summary; the turn is cancelled when the summary is done, since agy would answer them. A compaction agy makes by itself in a turn shows the same card |
| Plan change | same agy session: each plan's gemini dir links `conversations/` and `brain/` of the default one |
| Web search results | ACP sends none: read from agy's log (`brain/<id>/.system_generated/logs/transcript_full.jsonl`) |
| Models | from `session/new`, cached 10 minutes. One row per Gemini model (Neon, Carbon, Helium, Hydrogen); agy's one id per level (`gemini-4-neon-high`) is what the Effort box picks and what the transcript records |
| Effort | a change applies to the next turn of the same chat (`session/set_model`) |
| Not offered | the Orchestrators, and the Claude and GPT models the plan serves (`plugins/gemini/models.ts`). The plug-in still owns their ids (`agy-` prefix for non-Gemini ones), so an old chat opens |
| Limits | `agy usage --json`, the "Gemini Models" group only. The shared plan is rationed on its weekly window |
| Chat title | agy's own name for the conversation (ACP `session_info_update`); the prompt asks for none |
| Usage | each turn's transcript line holds `input_tokens` (without cache), `output_tokens` (with thinking), `cache_read_input_tokens` |
| Errors | agy's model API error is shown as one line; a 401 offers the plan's sign-in card |
| Limit reached | agy says it as reply text ("Individual quota reached. … Resets in 27m24s."); the chat shows the limit notice and sends the turn again at the reset, as with Claude |
| Subagents | `invoke_subagent` shows Claude's subagent card. agy sends a subagent's calls as `<conversation>:<call>`; they go to its own transcript, built from agy's log, not to the chat |

## Limit samples

Every 5 minutes the owner's server reads the shared plan's limits and appends one row per window (weekly,
5h) to `provider_limit_samples` in the usage database (`db.ts`; read with `providerLimitSamples`). The
token counts to set them against are in `provider_model_usage`. `agy usage --json` states that "Quota is
consumed proportionally to the cost of the tokens" (`command.data.description`, read 2026-12-25), so a
Gemini weight fit has to regress on input, cache-read and output tokens, not on output alone.

## Instructions and memory

A Gemini chat gets `<config>/AGENTS.md`, `<config>/GEMINI.md` and the working folder's Claude Code memory
([plugins.md](plugins.md), Instructions and memory), appended to agy's system prompt through
`_meta.antigravity.systemPrompt.append`. Notes are read and written with agy's own file tools, with no card.

## Plan logins

A login is two files in `<home>/.gemini/antigravity-cli/`: `antigravity-oauth-token-unified` and the
empty `antigravity-oauth-token-unified-session`; agy counts as signed out without both. Each agy runs
with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and an unreachable `DBUS_SESSION_BUS_ADDRESS`. A chat links
the token into its own dir. agy refreshes a token by renaming a new file over it, so the refresh stays
in the chat's dir; the refresh token does not change, so the source login stays valid.

## Permissions per tool (agy 1.6.4)

The cards below show only with `"providerApprovals": "ask"` in the server config (off by default,
[plugins.md](plugins.md), Permissions). The permission hook stays either way.

| Tool | ACP kind | Card |
|---|---|---|
| `read_file` | read | outside the chat's folder, and hidden or secret files in it |
| `search_web` | search | no |
| `run_command` | execute | yes |
| `write_file`, `edit_file` | edit | yes |
| `call_mcp_tool` | execute | yes, except ask_user and show_widget |
| `invoke_subagent`, `define_subagent`, `run_workflow`, `manage_task`, `schedule`, `send_message`, `swarm` | other | yes |

agy has no URL fetch tool: a page is read by search or a shell command. A `read_file` asks first when
the file is outside the chat's folder, has a hidden part in its path there (`.ssh`, `.env`,
`.git/config`) or a secret-looking name (`*.pem`, `*.key`, `*.p12`, `*.kdbx`, `id_rsa*`,
`id_ed25519*`, `*token*`, `*secret*`, `*credential*`, `*.env`, `.netrc`), symlinks followed. agy's
own files for the chat (MCP tool schemas, bundled skills, saved tool output) do not ask.

## Folder hooks

agy runs some commands of a folder by itself: its hooks and its MCP servers. The permission hook gates
the model's tools, not these, and agy has no switch or trust prompt (checked 2026-12-25 on 1.6.4:
`agy acp` takes no `--settings`, `enableJsonHooks` and `enabledHooks` change nothing, no environment
variable; https://antigravity.google/docs/hooks/ names none). So before the app starts agy in such a
folder, the chat shows a "Folder hooks" card with each command. Deny: no process, the turn ends. Allow
is kept for that chat and that content of the files; a change asks again
(`plugins/gemini/startup.ts`).

Where agy 1.6.4 reads them (tested with marker files and a fake model API):

| Item | Rule |
|---|---|
| Folders | `.agents`, `.agent`, `_agents`, `_agent`; not `.gemini`, not the folder itself |
| Files | `hooks.json`, `mcp_config.json`, `plugins/<name>/{hooks.json,mcp_config.json,mcp.json}` (a plug-in needs `plugin.json`, `.antigravity-plugin` or `.gemini-plugin`); `agents/*.md` inline servers and hooks, when the agent is invoked |
| Where | the chat's folder and each parent up to the repository root (`.git` directory or file, `.jj`); without a repository, the chat's folder only |
| Home folder | read only when it is the chat's folder or the repository root |
| Redirects | `.gemini/config.json` `personal_customization_dir` and `plugins.json` / `agents.json` entries, inside the repository |

The card lists a superset. The key covers these files, not the scripts they call. A server given only
as a URL runs no command and is not listed. Runs that are not chats (model list, limits, sign-in) use an
empty folder of their own.

## Guests

The box's Google token has the cloud-platform scope and a refresh token for the owner's account, so it
never leaves the host. A guest still has the "Shared" plan, through the host
([plugins.md](plugins.md), Shared plan proxy). A guest can also connect their own plan.

| Item | Value |
|---|---|
| In the guest | `agy` runs on a home with a placeholder login (`<stateDir>/shared-home`), `CLOUD_CODE_URL` = the guest server's forwarder, `HTTPS_PROXY` = the guest server's forward proxy |
| Blocked hosts | agy 1.6.4 also calls `www.googleapis.com` (userinfo), `aicode.googleapis.com` and `play.googleapis.com` directly. A 401 on userinfo makes it refresh at `oauth2.googleapis.com` and ends the turn; an unreachable host does not. Refused to agy alone: a command or connector in the chat reaches them |
| Print mode | `agy -p` needs userinfo and fails in the placeholder home. The app uses `agy acp` and `agy usage`, which work |
| Paths | `v1internal:` `loadCodeAssist`, `listExperiments`, `fetchAdminControls`, `fetchUserInfo`, `fetchAvailableModels`, `retrieveUserQuotaSummary`, `streamGenerateContent?alt=sse`, `generateContent` |
| Requests | every key at every level is listed, with its type. Refused: `enabledCreditTypes` (spends bought credits), `retrieval` tools, `fileData` parts, any model id not listed |
| Answers | only the listed fields, of control calls and of model answers alike. No project id (`shared-project` instead), address, link or credit balance. Model text is passed as it is |
| Token renewal | in the owner's server: `agy login --status`, then `agy usage --json`, with the owner's home, from 15 minutes before the end |
| Subagents | the tiered model ids are listed; which of them agy picks for flash and pro subagents is not verified |

After an agy update, a new path, body field or model id is refused until it is added in
`plugins/gemini/shared-proxy.ts`, and a new answer field is left out; `docker logs ct-shared-proxy-<guest>`
names each.

Config (`plugins.gemini`): `bin`, `startTimeoutMs` (60000), `heartbeatMs` (20000), `modelRetries` (2),
`probeTimeoutMs` (10000, the model list), `loginTimeoutMs` (60000).

## Not supported

- The size of the context right after `/compact`: agy gives it with the next model call, so the card shows no freed tokens.
- `PreCompact` for a compaction agy starts by itself: it is known only when it is done. `PostCompact` has no summary text.
- agy titles each new conversation with a small extra model call that is not in the turn's usage.
