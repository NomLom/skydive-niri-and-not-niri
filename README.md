# Skydive Voice for Linux

Unofficial Linux client for OpenAI Skydive. Share a monitor and control your
Wayland or X11 desktop with text or voice.

This fork adds a floating toolbar for KDE Plasma Wayland to [Nakasyou’s client](https://github.com/nakasyou/skydive-niri-and-not-niri). Type a request, dictate a draft locally or start live voice. Stop sharing without closing the toolbar.

<img src="docs/images/toolbar-idle.png" width="329" alt="Skydive Voice toolbar with separate text and microphone timers">

## Install on Bazzite

**[Start here for installation, sign-in, optional dictation, updates and recovery](docs/install.md)**

Tested on Bazzite 45 x86-64 with Plasma Wayland. Open Konsole as your usual desktop user. These commands install the tagged version under your home directory. No system layering or Flatpak is required.

```bash
git clone --branch toolbar-v1.0.0 --depth 1 https://github.com/NomLom/skydive-niri-and-not-niri.git "$HOME/skydive-voice" &&
cd "$HOME/skydive-voice" &&
bash scripts/install-bazzite.sh
```

Open **Skydive Voice** from the application menu. Review KDE's desktop permission prompt. Live use requires a Codex ChatGPT sign-in and Skydive access. Mute stops live audio input. **Stop** also ends desktop sharing.

- [Controls and screenshots](docs/guide.md#kde-voice-tray) · [Local dictation](docs/guide.md#local-dictation) · [Previous tasks](docs/guide.md#reviewing-previous-tasks)
- [Text readability and resolution tests](docs/resolution-tests.md) · [Account allowance display](docs/guide.md#codex-allowance-ring)
- [Restore a previous build](docs/install.md#roll-back-or-recover-a-missing-menu-entry) · [Troubleshooting](docs/install.md#troubleshooting) · [Uninstall](docs/install.md#uninstall)

## Manual build and CLI

You'll need Skydive access, a ChatGPT sign-in through Codex, [Bun](https://bun.sh/)
and the [native dependencies](docs/guide.md#requirements).

```sh
bun install --frozen-lockfile
bun run build
```

### Nix

The upstream Nix example below runs the CLI. Use the installation guide above for this fork’s KDE toolbar.

```sh
# Run without installing
nix run github:nakasyou/skydive-niri-and-not-niri -- --mic --repl

# Development shell with Bun and all native dependencies
nix develop
```

The flake builds the native helper and overlay and puts `ffmpeg`,
`pw-record`, `pw-play` and `pactl` on `PATH`. When `bun.lock` changes, update
the `outputHash` of `node_modules` in `package.nix`.

## Usage

```sh
# Interactive REPL with microphone
bun run start

# Text only
bun run cli --repl

# Microphone with explicit reasoning effort
bun run cli --effort medium --mic --repl
```

Type a prompt to connect and send it. Press Ctrl+C to quit.

On KDE Plasma Wayland, the optional [voice tray](docs/guide.md#kde-voice-tray)
can start, mute and stop a session with a selected [video size](docs/guide.md#video-size).

### REPL Commands

- `/mic [target]` — toggle the microphone or switch input sources
- `/mic-list` — list available audio sources
- `/mic-status` — show packet count and peak input level
- `/frame` — send the current screen frame
- `/tasks` / `/history` — show recent tasks or history entries
- `/sync` — show sync status
- `/effort <xlow|low|medium|high|xhigh>` — set reasoning effort for the next connection
- `/new` — disconnect and start a fresh history on the next connection
- `/disconnect` — close the session and stay in the REPL
- `exit` / `quit` — close the session and exit

[User guide](docs/guide.md) · [Protocol notes](docs/protocol.md)
