# Install Skydive Voice on Bazzite

This guide covers **NomLom's full floating toolbar** from `feat/floating-skydive-bar`. It includes the resolution options, session history, local dictation controls and usage ring. The separate upstream toolbar proposal has a smaller feature set. Start here after a clean OS install.

## What you need

- The tested setup is Bazzite 45, x86-64, KDE Plasma Wayland. Open **Konsole** on the desktop as your normal user. Keep a few GB free for builds and downloads.
- This is a native application with a KDE menu shortcut. There is no Flatpak package to import. The installer works in your home directory. It does not change the base image, layer RPMs, install system services or require a reboot.
- Live sessions require an account with Skydive access and a ChatGPT sign-in through Codex. This unofficial client can send your screen, microphone, typed requests and saved history to the service and control the desktop you approve. Review the code before granting access. You can build and run offline checks without signing in.
- The first build needs internet access. It downloads Bun, JavaScript dependencies and signed development packages. Dictation is a separate optional download.

## 1. Install

Copy the whole block into Konsole. The version tag selects the tested source even if the development branch changes later.

```bash
git clone --branch toolbar-v1.0.0 --depth 1 https://github.com/NomLom/skydive-niri-and-not-niri.git "$HOME/skydive-voice" &&
cd "$HOME/skydive-voice" && bash scripts/install-bazzite.sh
```

Already have that folder? [Reinstall or update](#reinstall-or-update) instead. The tag keeps the checkout on the selected revision until you switch versions. A detached HEAD message from Git is expected.

Wait for **Ready**. The installer creates a new build, checks it and points the **Skydive Voice** application menu entry at it. It does not start a session. Keep the checkout for updates. The installed build runs independently of it.

To add a desktop icon and check the installation offline, run these commands in the same folder.

```bash
python3 scripts/builds.py shortcut
python3 scripts/builds.py check
```

KDE may ask you to trust the desktop shortcut. The shortcut and application menu are independent. Repeat `shortcut` after changing builds to point both at the same version.

## 2. Sign in and open the app

1. If necessary, [install Codex CLI](https://developers.openai.com/codex/cli/) and sign in with ChatGPT using `codex login`. Check with `codex login status`. Access to Skydive is separate.
2. The client reads the local ChatGPT sign-in at `$CODEX_HOME/auth.json` or `~/.codex/auth.json`. A keyring-only sign-in may be invisible to the client. Read [Codex credential storage](https://learn.chatgpt.com/docs/auth) before deciding whether to use file storage. That file contains sensitive tokens. Never paste it into an issue, send it to anyone or add it to a backup of the app. The KDE launcher must see the same environment as the sign-in.
3. Quit any old tray via **Quit**. Open **Skydive Voice** from KDE's application menu. On supported desktops the permission prompt covers keyboard, pointer and one monitor. Only allow what you intend to share. The initial request closes after approval. The tray keeps temporary permission in memory and KDE can ask again after quit, disable or revocation.
4. The toolbar starts disconnected. The optional Codex allowance check can contact the account service. For an offline UI check, click **Ask…**, type a draft without pressing Enter, erase it, then click elsewhere. The field should shrink again.
5. When ready to share, send a short text request. The chevron edge turns blue. **Stop** ends the connection. Muting the right mic or hiding the bar leaves desktop sharing active. See the [illustrated controls](guide.md#kde-voice-tray).

## 3. Optional local speech to text

The right microphone is for live voice. Only the blue microphone on the left needs Whisper. Use this installer for English dictation on Bazzite x86-64.

```bash
cd "$HOME/skydive-voice" && bash scripts/install-dictation.sh
```

This installs a private Python 3.14.9 environment using uv, pinned Python packages and a specific Whisper base model revision. The model comes from Systran's faster-whisper-base repository on Hugging Face. Setup downloads files before testing offline with silent samples. No microphone recording is needed for that test. Running setup again checks the existing environment without replacing it.

Open the blue mic, speak and pause. The draft stays editable. Right-click the mic to opt into auto-send. Enter or auto-send can start screen sharing. A missing component opens a setup dialog with a copyable report. A custom `SKYDIVE_DICTATION_PYTHON` overrides the installed environment. See [dictation details](guide.md#local-dictation).

## Reinstall or update

Quit the running tray first. This command reinstalls the current checkout.

```bash
cd "$HOME/skydive-voice" && bash scripts/install-bazzite.sh
```

The following commands switch to the latest development version.

```bash
cd "$HOME/skydive-voice" &&
git fetch origin refs/heads/feat/floating-skydive-bar &&
git switch --detach FETCH_HEAD &&
bash scripts/install-bazzite.sh
```

For another published version, fetch and switch to its tag instead. To return to the tested source, use `git switch --detach toolbar-v1.0.0` in the original clone. The script builds the committed files only. It stops if tracked files have local changes. Use a fresh folder if you want to keep edits separate.

## Roll back or recover a missing menu entry

Each installation keeps a separate snapshot. This command lists the installed snapshots.

```bash
cd "$HOME/skydive-voice"
python3 scripts/builds.py list
```

The star marks the application menu target. Copy the short build name (including the dot and suffix). Replace `BUILD_NAME` below. This rechecks the build before changing the launcher. No rebuild or download is required.

```bash
python3 scripts/builds.py use BUILD_NAME
```

Reopen the app. Run `python3 scripts/builds.py shortcut` again if you use a desktop icon. Switching application versions does not roll back the history database.

## What to keep

Paths below assume the standard KDE data locations. Custom XDG directories change the corresponding paths.

| Location | What it contains |
| --- | --- |
| `~/skydive-voice` | Git checkout and installation instructions |
| `~/.local/share/skydive-niri/builds/` | Installed app snapshots with Bun, native helpers, dependencies, `REVISION` and `HEADERS.sha256` |
| `~/.local/share/applications/skydive-niri-voice.desktop` | Menu shortcut |
| `~/.config/skydive-niri/` | Bar position, opacity, timeouts and automatic task-review preference |
| `~/.local/state/skydive-niri/voice.sqlite3` | Private tray history, separate from the CLI database at `~/.skydive-niri.sqlite3` |
| `~/.cache/skydive-niri/build/` | Verified Bun archive, headers and repository metadata |
| `~/.local/share/skydive-niri/dictation/` | Optional Python environment. Recreate with the dictation installer on a new machine. |
| `~/.local/share/uv/` and `~/.cache/huggingface/` | Python runtime and model cache, possibly shared with other applications |

**Before reinstalling the OS**, quit the tray. If you want continuity, back up the settings folder and the entire private state folder together, including any database sidecar files. Store them securely. Restoring the state can send earlier history and attachments back to the service on reconnect. Restore them only to your own account with the app closed. Sign in afresh on the new system.

For a recovery copy without rebuilding, save a known-good build directory **including hidden files and symlinks** and a copy of the checkout. On a compatible Bazzite machine, place the build back under `~/.local/share/skydive-niri/builds/`, run `python3 scripts/builds.py list` and use the rollback instructions. The helper still needs compatible system libraries. If those have changed, rebuild. Keep private data separate from software archives.

## Uninstall

Quit from the tray. From the checkout run the following commands. Skip the first if you never added a desktop shortcut.

```bash
python3 tray/install.py --desktop --remove
python3 tray/install.py --remove
```

These commands remove only shortcuts marked as managed by this installer. Delete unwanted build folders from the file manager once you no longer need them. The checkout, caches, optional dictation environment, preferences and history are kept. Do not delete shared Codex sign-in files or shared model caches to uninstall this app.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Missing tools or GTK imports | The script needs Git, curl, tar, DNF5 with download support, rpmkeys, rpm2cpio, cpio, GCC, Make, pkg-config, gettext and Python 3.10+. Bazzite runtime packages include python3-gobject, python3-cairo, gtk3, gtk-layer-shell, libappindicator-gtk3, pipewire-utils and FFmpeg with libopus. Check your image and desktop edition. |
| Header RPM no longer available | The pinned files target Bazzite 45. Check `dnf5 repo list --all` for fedora, updates and fedora-multimedia. Only if you want to try newer packages, use `bash scripts/install-bazzite.sh --current-headers`. This downloads current signed headers and records new hashes. It is less reproducible. Do not bypass signature checks. |
| Linker error or missing library | Check the host versions of x264, libei, libavutil and libswscale. The installer uses host runtime libraries. Rebuild with headers matching the installed image. The previous launcher remains available after a failed build. |
| Existing launcher refused | The installer protects unrecognised shortcuts and symlinks. Inspect the file in KDE first. Move your old shortcut aside if appropriate. Early local installs may appear as `nakasyou-skydive.desktop`. Quit the old copy before using the new one. |
| Tray present but no bar | Enable **Show floating bar**. Check you are in Plasma Wayland. Quit and reopen if you changed displays. |
| Cannot start or mic does nothing | Enable **Enable sessions**, quit competing clients, check Codex sign-in and verify KDE portal approval. Check the default PipeWire input with `wpctl status`. |
| Grey allowance ring | The optional Codex CLI was unavailable or did not return recurring limits. Click Stop while offline to check again. |
| Dictation fails | Run the dictation installer again for a local check. If broken, quit the app, move the existing dictation folder aside and rerun setup. Leave shared Python and model caches intact. |
| Lost the checkout | Clone the same tag again. Existing installed snapshots can be selected with `scripts/builds.py`. |

## Other Linux systems and maintainers

The Bazzite installer is intentionally specific. On a conventional distribution, use the [native build dependencies](guide.md#requirements), the GTK requirements above and Bun. Run these commands from the project root.

```bash
bun install --frozen-lockfile
bun run build
python3 -B tray/doctor.py
python3 -B tray/install.py
```

This manual path runs from the checkout and uses Bun on PATH at installation time. Keep the folder and Bun executable in place. The snapshot manager is for the Bazzite path only. The optional GUI targets Plasma Wayland. The [CLI](../README.md#usage) can be built separately.

The Bazzite installer uses a Git archive, a SHA-256 checked Bun 1.5.0 archive, frozen `bun.lock`, and [24 header checksums](../scripts/bazzite-45.sha256). DNF downloads packages from configured repositories for this command only. The installer checks RPM signatures and unpacks headers into a temporary build directory. It filters private pkg-config dependencies for shared linking, then discards the staging directory. System libraries, drivers and the compiler remain host dependencies. Binary output can vary across system updates.

Run the following from a built checkout with the development dependencies and Bun available. The GUI tests need an unlocked Wayland display with GTK Layer Shell and a private D-Bus. A locked screen can pause animation frames and fail the layout test. Do not supply real prompts, secrets or recordings.

```bash
bun run typecheck
bun test
bun run test:ui
make -C native/desktop test-capture
for check in tray/test_*.py; do
    dbus-run-session -- python3 -B "$check" || exit 1
done
```

Before tagging a build, test the installer from a fresh clone with isolated data directories. Verify a second install, selection of the previous build, shortcut removal, recovery and the offline dictation probe. Never commit home directories, credentials, recordings or local history.
