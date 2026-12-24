#!/usr/bin/env bash
# Optional local English dictation. Nothing here opens the microphone.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
[[ $EUID != 0 && $(uname -m) == x86_64 ]] || { echo "Run as a desktop user on x86_64 Linux."; exit 1; }
base="$HOME/.local/share/skydive-niri"
dest="$base/dictation"
mkdir -p "$base"
probe() {
    "$1" -I tray/check_dictation.py | python3 -c '
import json, sys
info = json.load(sys.stdin)
for k,v in info.items(): print(k,v)
sys.exit(0 if info.get("Whisper base") == "ready" and info.get("pw-record") == "ready" else 1)'
}
if [[ -e "$dest" || -L "$dest" ]]; then
    echo "Checking the existing dictation environment without replacing it."
    probe "$dest/bin/python" || { echo "See the repair steps in docs/install.md."; exit 1; }
    exit 0
fi
command -v pw-record >/dev/null || { echo "Install PipeWire tools first."; exit 1; }
work=$(mktemp -d "$base/.setup.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
python3 -m venv "$work/tools"
"$work/tools/bin/python" -m pip install --only-binary=:all: uv==0.13.5
uv="$work/tools/bin/uv"
"$uv" python install 3.14.9 --no-bin
"$uv" venv --relocatable --python 3.14.9 "$work/env"
python="$work/env/bin/python"
"$uv" pip install --python "$python" --only-binary=:all: --no-deps -r scripts/dictation-linux-x64.lock
"$uv" pip check --python "$python"
echo "Downloading the Whisper base model for offline use"
export HF_HUB_DISABLE_TELEMETRY=1 HF_HUB_DISABLE_IMPLICIT_TOKEN=1
"$python" -I -c 'from faster_whisper import WhisperModel; WhisperModel("base", device="cpu", compute_type="int8", revision="ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66")'
touch "$work/env/.skydive-pinned-model"
probe "$python"
mv -T --no-clobber "$work/env" "$dest"
probe "$dest/bin/python"
echo "Dictation ready. Open the toolbar and click the blue mic."
