# skydive-niri

Unofficial Linux / Wayland (`niri`) client for OpenAI Skydive (`POST /realtime/sd`), with a native C Wayland overlay UI (`zwlr_layer_shell_v1` + `ext_background_effect_manager_v1` + `zwp_virtual_keyboard_manager_v1` + Cairo/PangoCairo).

## Requirements

- [Bun](https://bun.sh/)
- `niri`, `grim`, `ffmpeg`, `pw-record`, `pw-play`, `ydotool` (`ydotoold` running)
- `gcc`, `cairo`, `pangocairo` (for building the native Wayland UI)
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
- `/disconnect` / `exit` — close WebRTC session
