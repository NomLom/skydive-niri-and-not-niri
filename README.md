# skydive-niri

Unofficial Linux / Wayland (`niri`) client for OpenAI Skydive (`POST /realtime/sd`), with a native C Wayland overlay UI (`zwlr_layer_shell_v1` + `ext_background_effect_manager_v1` + `zwp_virtual_keyboard_manager_v1` + Cairo/PangoCairo).

## Requirements

- [Bun](https://bun.sh/)
- `niri`, `grim`, `ffmpeg`, `pw-record`, `pw-play`, `ydotool` (`ydotoold` running)
- `gcc`, `pkg-config`, `cairo`, `pangocairo`, `json-c` (for building the native Wayland UI)
- `~/.codex/auth.json` with valid ChatGPT OAuth tokens (`tokens.access_token` / `tokens.account_id`)

## Setup & Build

```bash
bun install
bun run build:ui
```

## Usage

```bash
# Interactive REPL with live microphone + native Wayland UI
bun run start

# Or with explicit options
bun run skydive-niri.ts --mic --repl
bun run skydive-niri.ts --effort medium --mic --repl
```

### REPL Commands

- `/mic [target]` — toggle microphone or switch PipeWire source
- `/mic-list` — list available PipeWire sources
- `/mic-status` — show live Opus RTP packet count and input peak level
- `/frame` — manually send a screen frame
- `/tasks` / `/history` — inspect local SQLite history (`~/.skydive-niri.sqlite3`)
- `/effort <xlow|low|medium|high|xhigh>` — set reasoning effort for next connection
- `/sync` — show the current synchronized revision, in-progress transfers and task states
- `/disconnect` / `exit` — close the WebRTC session
- `/new` — disconnect and start a fresh history on the next connection (CLI option `--new`)

## Session and history behavior

The client opens a negotiated, ordered DataChannel with ID 0. It checks the answer against
`session.created` before starting desktop capture. Disconnecting cancels queued work,
stops media and gives the peer up to one second to acknowledge `session.close`.

The client resumes the last confirmed history for the current account ID. After
eight idle hours it starts a new session ID and retains synchronized data. The
first connection after upgrading a database without an activity timestamp resumes
the saved session. Without an account ID each connection has a separate history.
Use `/new` or `--new` to recover if the server no longer recognizes a history.
A new history replaces the previous synchronized snapshot and attachments for that
account only after the server confirms the offered revision and history.
If two clients open the same account's history, the latest confirmed connection
owns the SQLite writer. A superseded client cannot commit further changes or
request more archive data. Reconnect it to use the latest state.

The local SQLite file also stores the synchronized task, file and item records,
and any attachment bytes the server supplies. Treat it as private data. During
restore the client can send these records and attachments back to the service.
Only attachments cited by files in the restore snapshot are available for retrieval.
The client checks each attachment's byte count and SHA-256 ID before saving or returning it.
On successful startup, the client prunes unreferenced expired items, including
conversation text at least 30 days old. The legacy REPL logs stay local.

A `memory.updated` success requires a committed SQLite transaction. Missing attachment
chunks block the update until received, rejected, or inactive for 30 seconds.
The client rejects conflicting revisions and keeps a frozen restore view while new
updates commit. Live updates must fit the tasks, files and snapshot metadata in
7 MiB. The client pages any excess history items and can also defer task rows
and file folders from older, larger databases. History pages normally fit in
256 KiB. An indivisible record or folder may occupy a larger page. A request for
page zero with `gzip-binary-v1` streams the deferred pages. Fully inline restores
have no page zero. The client can retry recognized unsupported-field errors with
a reduced offer and use a checkpoint when task metadata exceeds the budget.

## Desktop control

`desktop.ts` separates screen capture, input, the overlay and optional user activity
detection. `niri.ts` wires up the existing niri, grim, ffmpeg, ydotool and Wayland
components. The current adapter shares the user's seat and reports Level 0.
The model cursor is visual. Clicks and drags move the shared pointer.
There is no independent physical-input monitor in this adapter.

Rebuild the UI with `bun run build:ui` after updating. Its startup handshake enables
drawing previews, canvases and confirmation prompts. The pointer-only fallback
cannot render drawings or reviews. `ui/drawing.h` caches a Cairo layer for the
current scene and uses Pango for labels.

See [protocol notes](PROTOCOL.md) for native evidence, limits, and unverified
interoperability details.

## Verification

```bash
bun run typecheck
bun run test:ui
bun test protocol.test.ts desktop.test.ts history-sync.test.ts session.test.ts
bun test loopback.test.ts
```

The last test uses two local WebRTC peers bound to IPv4 loopback with public STUN
disabled. It requires local UDP sockets. The tests do not use desktop capture,
microphone input, account credentials or remote services.
