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

The client resumes the last confirmed history for the current account ID. When the
ID is unavailable, it starts a separate history for each connection. Use `/new`
or `--new` to recover if the server no longer recognizes a history. A new history
replaces the previous synchronized snapshot and attachments for that account
only when startup succeeds. The existing `/tasks` and `/history` logs remain separate.

The local SQLite file also stores the synchronized task, file and item records,
and any attachment bytes the server supplies. Treat it as private data. During
restore the client can send these records and attachments back to the service.
The client does not include the legacy REPL logs in these transfers.

A `memory.updated` success requires a committed SQLite transaction. Missing attachment
chunks block the update until received, rejected, or inactive for 30 seconds.
The client rejects conflicting revisions and keeps a frozen restore view while new
updates commit. A 7 MiB budget limits the inline snapshot. Larger histories can
defer task rows, file folders and history items. History pages normally fit in
256 KiB. An indivisible record or folder may occupy a larger page. A request for
page zero with `gzip-binary-v1` starts a sequence of compressed pages.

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
bun test protocol.test.ts desktop.test.ts history-sync.test.ts
bun test loopback.test.ts
```

The last test uses two local WebRTC peers bound to IPv4 loopback with public STUN
disabled. It requires local UDP sockets. The tests do not use desktop capture,
microphone input, account credentials or remote services.
