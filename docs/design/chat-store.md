# Chat store: how the app keeps, syncs and shows chats

Status: design, 2026-12-23, written against `fa2d7de`. Step 0 of section 7 is built (`chat-cursor.ts`); the store is not.
Times in complaint quotes are UTC, as stored in the chat files. All other times are local.

## 1. Summary

| Question | Answer |
| --- | --- |
| Why were whole files read? | The app never had a store. Every list, open, catch-up and search rebuilt its answer from the `.jsonl`. This was so from the first version (`06e4c5d`, 2026-08-26 18:43), before the device cache (`45d075f`, 23:02) and before any sync fault. |
| Did the sync failures cause it? | Not the whole-file read itself. They made it run far more often: catch-up on a 15 s push, on every return to the app and after every turn. Each one read the whole file to answer "what is new". |
| Was catch-up correct? | No, until step 0. The cursor was off by one since `3575b97` (2026-09-01). A device that caught up after a turn lost the next user message: 293 of 299 cases on real chats. |
| Recommendation | A SQLite store fed from the `.jsonl` files. It holds finished rows with permanent ids. One rising number marks every change. A count and a checksum let the device prove that it has everything. |
| Cost | About 0.7 GB on disk for all 10,551 chats, search index included. First build: about 95 s with 4 low-priority readers. |

## 2. Requirements

### 2.1 What Filip has said

| # | Date (UTC) | Words |
| --- | --- | --- |
| F1 | 08-30 (project note p01) | "push everything to cache constantly... when I open the app I always see immediately everything" |
| F2 | 08-30 20:45 | "responses sometimes look cut off" |
| F3 | 08-31 02:20 | "my message gets put in right in the middle of your response" |
| F4 | 08-31 20:41 | "When I send a message mid-turn sometimes it disappears even though the agent responds to it" |
| F5 | 08-31 21:50 | "the clock on a queued message does not turn into checkmarks once we're back online" |
| F6 | 09-01 18:47 | "I sent messages from my phone to the TTP convo and they don't appear on my laptop's view" |
| F7 | 09-01 18:54 | "a way for clients to hold their cache, use the livestream for new things, pull from GET endpoint what it missed in SEQ" |
| F8 | 09-03 21:35 | "responses look like the beginning is getting cut off" |
| F9 | 09-09 17:02 | "a chat I read on my phone will have an unread state on my laptop" (again 12-03 20:58) |
| F10 | 09-14 18:03 | "new conversations do not get pushed to all clients until they refresh" |
| F11 | 10-07 14:17 | "when I send mid-turn messages and switch conversations and then switch back the messages I sent are gone" |
| F12 | 10-24 11:49 | "going between devices the list of conversations and per conversation history doesn't always sync correctly until I close and reopen the app" |
| F13 | 11-20 22:49 | "Zach missing all his conversations yesterday" |
| F14 | 12-23 12:10 (local) | "app caching chats but missing things while it's offline and then having to fetch the things that happened in the meantime" |

F7 is this design in one sentence. `3575b97` tried to build it the same day. It gave the live stream and the
file two different cursors, and one of them is wrong (section 3.3).

### 2.2 Requirements

| # | Requirement | Source |
| --- | --- | --- |
| R1 | A chat opens at once from the device. The network is never in the way. | F1, `8cbfcec` |
| R2 | List and cached chats are readable offline. | F1, `1214162` |
| R3 | What a device missed arrives completely and exactly once, whatever the length of the gap. | F6, F12, F14 |
| R4 | The device can prove that it has everything. If not, it repairs itself and leaves a log line. | F12: closing the app was the only repair |
| R5 | A message written offline is sent exactly once, also across a server restart. Its text is never lost. | F5, `1214162`, `c3c0b9f` |
| R6 | A message is visible from the tap on Send until its answer, on every device, also mid-turn. | F4, F11, `114141a`, `4fa4789` |
| R7 | Several devices show the same chat, list, title, favourite and unread state. | F6, F9, F10, F12, `774c5b6`, `678413a` |
| R8 | A half-written reply shows whole on opening, and becomes the finished reply without doubling. | F2, F8, `f19b21f`, `6464c1c` |
| R9 | Nothing that arrives during a reply splits or moves it. | F3, `3575b97` |
| R10 | Edit and delete act on one permanent message id. All devices drop the removed part. | `6b30e2b`, `09bae25` |
| R11 | Compaction shows as one card with its numbers. The hidden recap does not show. | `d5a4cd0` |
| R12 | Records written late or out of order show in the right place. | retry rows in `parseTranscript`, app-runner.ts:1908 |
| R13 | Task, spawned, workflow and terminal chats update like the rest. | `8cd9171`, `22a0ee5`, spawned.ts |
| R14 | Other programs write the same files. The app only reads them, except delete and delete-from-here. | Claude Code CLI, `8c9e72a` (session lock) |
| R15 | A restart loses no message and causes no full reload. | `760fff3`, `8e4ddf9`, F6 19:00 "every time you restart this happens" |
| R16 | Search covers all chats and does not slow down other requests. | `239dedf`; today it reads the newest 200 files whole |
| R17 | A chat of 1 GB costs no more to open or follow than a small one. | 12-23: requests of 14 to 20 s |
| R18 | A weak link gets small answers that can stop and continue. The newest part comes first. | `1214162` (mountain link), `8cbfcec` |
| R19 | Each guest has the same code and their own store. A missing store never means missing chats. | F13, `d969333`, update-guests.sh |
| R20 | Only chats show in the list, not other programs' runs. | `070351c`, `isChat` |
| R21 | Only a message with proof that a person typed it is a user bubble. | `e2198d5`, user-rows.ts |

## 3. How it works today

### 3.1 The path of a message

1. The page adds the bubble and posts it. If that fails, it goes to an IndexedDB queue. The page or the service worker sends it later.
2. `Conversation` (app-runner.ts:563) runs the turn. It numbers every token and event (`_seq`) in a memory log of 5,000 entries, under an `epoch` that is new after each restart.
3. Claude Code writes the finished records to the `.jsonl`.
4. An open page gets the live events (SSE). `applyEvent` folds them into bubbles. The bubbles are cached by position.
5. A page that opens or comes back asks `/app/api/conversation/:id?since=N`. The server turns the whole file into an event list and cuts it at position N.
6. If the page is closed on Android, a push every 15 s makes the service worker ask the same. It parks raw events until the next open.

So one chat has **two histories**: the live log (epoch and seq) and the file (position in a list). They share no
ids for replies: a live block is `<message id>:<index>`, the same block from the file is `<record uuid>:0`.
Nearly all sync code exists to guess which history a bubble came from.

### 3.2 Is the guess about the sync failures true?

| Commit | What it did to reading |
| --- | --- |
| `06e4c5d` 08-26 18:43 | First version. `convMeta` and `replayTranscript` both read the whole file on each call. No cache or catch-up existed yet. |
| `8cbfcec` 08-30 | Added `?since=`. The answer became small, the read stayed whole. Added three regular callers: push every 15 s (up to 8 chats), 12 chats at start, and a cursor check after each turn. |
| `1499688` 10-04 | Cached the parse by size and time, after memory reached 64 GB. |
| `38b6fac` 10-24 | Catch-up on every return to the app, list every 60 s (repair for F12). |
| `7eca4ad` 11-12 | Dropped images after the parse, after four out-of-memory kills. |
| `fa2d7de` 12-23 | Reads only appended bytes. |

Both caches held only while a file did not change. A working chat changes all the time. **The origin was the
missing store. The sync repairs multiplied its cost.**

### 3.3 Faults found in `fa2d7de`

A to E are repaired by step 0. F and G are open until steps 3 and 4.

Reproduced with the real server and client code on copies, `faults.ts` and `cursor*.ts` in the lab folder.

| # | Fault | What a person sees | Evidence |
| --- | --- | --- | --- |
| A | The event list ends with a `model` event that is counted in the cursor. When the chat grows, that place holds a real event, which the client skips. | The next message or tool result is missing until a full reload. | Cut anywhere: 1,575 of 1,891 catch-ups differ, 192 of 200 chats. Of those, 985 lost a message, reply, tool call or result; the other 590 lost another event type, such as the token footer. Cut before a user message: 293 of 299 lost that message. With the cursor one lower: 0 wrong. The live server counts it the same way. |
| B | The live log keeps 5,000 events, tokens included. A longer gap is not detected. | A reply with a hole in the middle. | 6,000 events missed: client held 5,010 of 6,010 characters, no signal |
| C | After "Delete from here", a second device's cursor is valid again once the chat has grown. | Deleted messages stay, new ones are missing. | Reproduced |
| D | A delta answer does not move the stream cursor, so the stream sends the same events again under other ids. | A message and its reply appear twice. | Reproduced |
| E | A retry row written late is placed earlier in the list and shifts every position after it. | A reply doubled in its bubble. | Reproduced |
| F | Double sends are recognised for 2 minutes, in memory only (app-server.ts:80). | A queued message can be sent twice after a restart or a long gap. | Read in code, not reproduced |
| G | The service worker deletes a queued message when a terminal runs that chat (409). | The text is gone, with no notice if the app is closed. | sw.js:171; its test asserts it |

Fault A came in with `3575b97`, the commit that was to fix F6. The "close and reopen" in F12 fits it: after a
live turn the cached cursor is often marked unsafe, and a cold open then loads the whole chat.

### 3.4 Where past faults came from

| Fault | Fix | Cause group |
| --- | --- | --- |
| Reply on disk, screen blank for an hour | `f3f7243` | two histories |
| Phone messages not on laptop (F6) | `3575b97` | reconnect without a cursor |
| Start of a reply missing (F8) | `f19b21f` | cursor moved before the gap was read |
| Mid-turn message gone (F4, F11) | `4fa4789`, `114141a` | live and file show different events |
| Reply and tools twice after switching | `2bef6c9` | two histories |
| Half reply as raw code | `6464c1c` | live part in neither history |
| Each follow-up a new chat | `8e4ddf9` | temporary id |
| Edit hit the wrong message | `6b30e2b` | position instead of id |
| Compaction card without numbers | `d5a4cd0` | two parsers for one event |
| Unread on other devices (F9) | `774c5b6`, `678413a` | state kept per device |
| Memory 64 GB, OOM kills, 20 s requests | `1499688`, `7eca4ad`, `fa2d7de` | no store |

### 3.5 Mechanisms that only cover another mechanism

| Mechanism | Covers |
| --- | --- |
| `evDirty`, `evCount = 0` | live events do not count in the file cursor |
| `?meta=1` and the 3 s wait after a turn | `evDirty` |
| `epoch`, resync | the live log dies with the process |
| `openBlocks`, `partial` | the file lacks the running reply |
| `reconcile`, `localAhead`, `trailingUnsent`, `pendingEcho`, `ECHO_TTL` | full replacement would remove bubbles the file does not have yet |
| `missingIds` full load | cached bubbles without an id |
| `mergeAsks`, `mergeWidgets` | live and file use different ids for a question |
| `conv_pending`, `PENDING_CAP` | the service worker cannot run the page's reducer |
| `replayCache`, `replayInflight`, `metaCache`, `activityCache`, kept lines | no store |

## 4. Measurements

All read-only, at nice 19, with load around 50 on 24 threads.

| What | Result |
| --- | --- |
| Top-level chat files | 10,551 files, 7.2 GB, largest 780 MB, 65 over 10 MB |
| Subagent files (not in the store) | 2,141 files, 26.4 GB |
| Rows after the parse | about 376,000, 342 MB of text |
| Store size | 549 MB, plus 145 MB word index or 327 MB substring index |
| First build | about 95 s with 4 readers (each file parsed twice by the test, so an upper bound) |
| Largest chat (780 MB) | 9,232 rows, 6.4 MB of text |
| List of 40 | 0.02 ms |
| Last 200 rows of the largest chat | 0.22 ms, 125 KB |
| Catch-up, 20 changed rows | 0.09 ms |
| Count and sum, longest chat (21,688 rows) | 1.2 ms |
| Search all chats, word index | 0.1 to 1.2 ms for words |
| Search all chats, no index | about 250 ms |
| One row written and committed | 0.06 ms, worst 36 ms |
| Check size of all files | 87 ms |
| Chats started by the app | 355 found; 179 MB with tool output capped at 8 KB. Last 30 days: 226 chats, 116 MB. |

Facts the design uses:

- 0 of about 237,000 shown records lack a `uuid`; 6 are repeated inside their file.
- 5,450 assistant records checked: each holds exactly one block and carries the API message id.
- About 6,200 records have an earlier timestamp than the one before. Order must come from the file, not the clock.
- 35 active files watched for 40 s: 2 grew, no earlier byte changed.
- A record reached the file 128 ms after its own time (median, only 14 records; 2 took about 8 s).
- One file is not readable by the service user. The store must skip and log such files.

## 5. Designs

### A. Keep the files, repair the present way

Count the cursor correctly, use record ids, detect log gaps, keep `transcript-lines.ts`.

- Pro: smallest change. No new data on disk.
- Con: two histories remain, so section 3.5 mostly remains. Every restart reads the files in use again. Search still reads whole files. Large chats stay in memory.
- Removes: the 3 s cursor check and little else.

### B. Store of finished rows, fed from the files (recommended)

The server turns records into rows once and stores them. Devices hold copies of rows.

- Pro: one history, one id, one number. List, open, catch-up and search are the same few queries. It can be deleted and rebuilt at any time, because the files stay the truth. Terminal chats need no special path.
- Con: 0.7 GB. A second copy that can be wrong, so it needs a checker. A finished row appears when Claude Code has written it, not when it was streamed.
- Removes: section 3.5 completely.

### C. The app's own event log as the truth

The runner writes each live event to the database. Files are imported only for terminal chats.

- Pro: no wait for the file. App notices are stored like everything else.
- Con: two ways in (live and import) that must agree, which is today's fault again. A crash between database and file leaves them different, and Claude resumes from the file. Token events make the log large.
- Removes: the replay for app chats only.

### D. Ready-made sync engine (Replicache, ElectricSQL, PowerSync)

- Pro: client sync and offline storage come finished.
- Con: the feed from the `.jsonl`, the half-written reply and the once-only send still have to be written. A further service or a Postgres per guest container. Judged a poor fit on 2026-08-28 (project note p02). Current versions not checked again.
- Removes: client cache code, adds a dependency in the most critical path.

| | A | B | C | D |
| --- | --- | --- | --- | --- |
| R3, R4 complete and provable | partly | yes | app chats | yes |
| R15 restart | re-reads | yes | yes | yes |
| R16 search | no | yes | yes | extra work |
| R17 1 GB chats | after first read | yes | yes | yes |
| Can be thrown away and rebuilt | nothing to rebuild | yes | no | partly |

## 6. Recommendation: B

### 6.1 Two databases

`chats.db` is derived and can be deleted at any time. `app.db` holds what exists nowhere else and is backed up.
Both use `bun:sqlite`, which is already in use, so guests need nothing new.

```sql
-- chats.db
store(id, parser_version, rev)            -- id is new when the store starts from zero; rev is the one rising number
file(path, chat, ino, read_at, sig, size, line_no, parser_state, error)
chat(cid, id, project, cwd, entry, title, first_text, last_ts, model,
     rev,                                 -- last change of the list entry
     head, n, sum,                        -- last change, count and checksum of its rows
     gone)
row(cid, id, pos, rev, kind, body, full_size, gone)   -- unique (cid,id); index (cid,pos), (cid,rev)
words                                     -- search index over user and reply text

-- app.db
send(id, chat, text, options, state, accepted_at)     -- id = message id made on the device
app_row(chat, id, after_id, kind, body)               -- notices the app itself makes
```

- **row.id**: the record `uuid` for a message, reply, thinking block, notice or compaction; the tool use id for a tool card. A tool result, a question's answer and the token footer update their row.
- **row.pos**: line number × 1024. A late retry row takes a free place before the record it belongs to.
- **row.rev**: every insert, change or removal takes the next `rev`. One counter for the whole store, so one number also covers the list.
- **gone**: a removed row stays as an empty marker, so other devices learn of it.
- **body**: tool output over 8 KB is stored whole and sent as an 8 KB preview. The rest loads on tap.

Titles, favourites and read marks stay in their present files. A change to one also raises `chat.rev`.

### 6.2 Feeding the store

One worker thread owns `chats.db`. The main loop never reads a chat file.

1. Triggers: a message from the SDK, a file watch, and a sweep (recent files every second, all files every minute).
2. Read only the new bytes with `readAppended`, which exists.
3. Turn records into rows. `applyEvent` moves from the page to the server, so one reducer exists.
4. Write rows, `parser_state`, `read_at` and the chat's `head`, `n`, `sum` in **one transaction**. A crash repeats the step with the same ids and changes nothing.
5. If the file shrank or was replaced, parse it again and compare by id. Only different rows get a new `rev`. Missing rows become `gone`.

An SDK message is only a signal to read. It is never a second source of rows.

### 6.3 The running part

The half-written reply is not stored. It is one small object per live chat, always sent whole on connect:
`{phase, asks, widgets, draft: {message id, block, text}}`. New tokens go out as `{block, at: <character offset>, text}`.
If `at` is not the length the device holds, the device asks for the object again. When a finished row arrives, the
same message to the device names the draft block it replaces.

### 6.4 Catch-up

```
GET /app/api/sync/list?store=S&rev=R      -> { store, to, chats: [changed entries with head, n, sum], more }
GET /app/api/sync/chat/:id?store=S&rev=R&from=P&limit=N
                                          -> { store, full, to, rows, more, n, sum }
stream: { store, chat, from, to, rows, n, sum }   and   { chat, live }
```

The device holds `store`, `rev` and `from` (the first position it has) per chat, and rows keyed by id.

1. **Open**: show the cached rows. Without a cache, ask for the last 200 rows. Older rows load on scrolling up.
2. **Return to the app, or connect**: get the list. Every chat whose `head` is higher than the device's `rev` is behind. No other chat is asked for.
3. **Apply a page**: write its rows and its `to` in one IndexedDB transaction. A cut link continues from the last page.
4. **Stream**: if `from` equals the device's `rev`, apply. If `to` is not higher, ignore. Otherwise there is a gap: go to step 2 for this chat.
5. **Proof**: at the end the device compares the number of rows and the checksum over id and `rev`, from position `from` on.
6. **No match**: drop the rows of this chat, load it again once, and send a `[sync] mismatch` log line with the chat and both numbers. If it still does not match, show the server's rows and log an error. Never a loop.
7. **Other store id**: load the held chats again, open chat first.

Lost, doubled or late stream messages do no harm, because a row is replaced by its id and a gap is visible.
The service worker runs the same module and writes the same rows. The push stays a doorbell.

### 6.5 Sending

1. The page writes the message with its id to `outbox` first. The bubble is drawn from there.
2. The server writes `send` before it answers. The same id again gets the same answer, with no time limit.
3. The message counts as done when its id appears in the chat file (user record, mid-turn attachment or hook block record).
4. On restart, a message that was accepted and is not in the file runs again under the same id.
5. The device removes it from `outbox` when the row with that id arrives.
6. If the server refuses it (a terminal runs the chat), it stays in the chat as "Not sent" with its text.

### 6.6 Edit, delete, search, guests

- **Edit** still forks through Claude Code. The new chat is a new file and new rows.
- **Delete from here** still cuts the file. The feeder marks the rows as gone and every device drops them.
- **Delete chat** marks the chat gone. Every device removes its copy.
- **Search** uses the word index. It finds words and beginnings of words in all chats. The middle of a word is no longer found; the substring index would allow it for 182 MB more.
- **Guests** run the same code with their own two databases under `/config`. Until a guest's store is built, the list comes from the files, so it is never empty.
- **Subagent files** stay outside and are read when opened, as today.

### 6.7 Building and rebuilding

A new parser version or a lost file starts a rebuild in the background: newest chats first, a chat that is opened
goes to the front. With a new parser version the rows are compared by id, so devices load only what changed.

## 7. Going live

| Step | Change | Check before the next step | Undo |
| --- | --- | --- | --- |
| 0 (built 2026-12-23) | Repair faults A to E in the present code: the cursor is a count plus a fingerprint, a hole in the live log forces a reload, a tail answer moves the stream cursor. Old device cursors get one full load. | 2,190 catch-ups on real chats, 0 wrong; browser walk-through in the guest image | revert |
| 1 | Feeder writes `chats.db`. Nobody reads it. A checker compares it with `replayTranscript` for each changed chat. | 7 days, 0 differences | switch off, delete the file |
| 2 | List and search read the store. | Same list as from the files | switch |
| 3 | `send` table. | Restart test with a queued message | switch back to the 2-minute memory |
| 4 | New sync routes and new client, with its own IndexedDB name. On per device, Filip's laptop first, then his phone. | 7 days, 0 `[sync] mismatch` | switch; the old cache is untouched |
| 5 | On for all devices, then for guests. | 7 days | switch |
| 6 | Delete the old code, routes and IndexedDB. | | revert |

Steps 0, 1, 3 and 6 need a backend restart, which stops running chats. Step 2 can ship inside the restart of
step 1, behind its switch. The routes of step 4 can ship with step 3.

### Deleted at the end

- Server: `replayCache`, `replayInflight`, kept lines, `metaCache`, `activityCache`, `seenSends`, the 5,000-event log, `epoch`, `runStart`, `subscribeSince`, `openBlocks`, `?since` and `?meta`, the file loop in search.
- Client: `evCount`, `evDirty`, `hydrate`, `applyDelta`, `reconcile`, `trailingUnsent`, `pendingEcho`, `mergeAsks`, `mergeWidgets`, the 3 s cursor check, the start-up prewarm, `settleQueued`, both old cache formats.
- Service worker: `conv_pending` and its own fetch logic.

The 11 blocks measured come to about 580 lines. The live log and stream resume code is extra. The feeder, routes
and new client add code, so this is a change of kind, not a promise of fewer lines.

## 8. Tests

The main test runs the real store and the real client module, with a fake network. It drops the client at every
step, brings it back at every later step, cuts it after each page, and loses, doubles and delays stream messages.
The client must end with exactly the server's rows and draft.

A model of the protocol already passes this (`proto2.ts` in the lab folder):

| Run | Runs | Wrong at the end |
| --- | --- | --- |
| Protocol as designed | 20,640 | 0 |
| Device holds only the newest part | 20,640 | 0 |
| Planted fault (a row left out of answers), with the check | 10,320 | 0, with 20,821 mismatches caught |
| Same fault without the check | 10,320 | 8,188 |
| Sends, dying at each point, 1 to 3 retries | 18 | 0 |

It is a model. It does not cover IndexedDB, the real parser or Claude Code.

| # | Test | Would have caught |
| --- | --- | --- |
| 1 | Cache at every record of real chats, grow, catch up, compare with a fresh load | A, F6, F12 |
| 2 | Gap longer than any buffer | B, F2 |
| 3 | Cut on device 1, grow, catch up on device 2 | C |
| 4 | Catch up while the stream runs | D, `2bef6c9` |
| 5 | Late retry row, all record orders | E |
| 6 | Open at every token of a reply | F8, `f19b21f`, `6464c1c` |
| 7 | Mid-turn message, switch chats, come back | F4, F11 |
| 8 | Same send id before and after a restart, and an hour later | F |
| 9 | Refused message with the app closed: text still there | G |
| 10 | Kill the feeder between any two writes, restart, compare with a fresh build | R15 |
| 11 | Two devices: read, rename, favourite, delete, new chat | F9, F10 |
| 12 | Empty or missing store: the list is complete | F13 |
| 13 | 1 GB file that grows: longest stop of the main loop under 50 ms, memory flat | 12-23, OOM kills |
| 14 | Compaction, fork, hook block, spawned and terminal chats: store equals replay | R11, R13 |
| 15 | Service worker writes, page opens: same rows as page only | `conv_pending` faults |

## 9. Not verified

| Point | How to settle it |
| --- | --- |
| The live SDK message and its file record carry the same `uuid`, needed for draft to row | Log both in step 1. If not, match by API message id and block order. |
| Claude Code never changes earlier bytes | Only 40 s watched. Log every reset of `readAppended` in step 1. |
| Delay from SDK message to file record | Only 14 records measured. Log it in step 1. A long delay only keeps the draft on screen longer. |
| `/compact` and other slash commands keep the message id in the file | Test before step 3. |
| IndexedDB speed and storage limit on the phone | Measure at the start of step 4. |

Lab folder: `/media/nas/filip/chat-store-lab` (scripts and logs). The trial databases and chat copies were deleted; `build.ts` and `merge.ts` make them again.

## 10. Open for Filip

1. How much a phone keeps for offline reading. Proposal: favourites and the last 30 days (226 app chats, about 116 MB). Today: at most 150 chats.
2. A message written for a chat that a terminal is running. Proposal: keep it as "Not sent" with a Send button. Other option: send it by itself when the terminal closes. Today it is dropped.
