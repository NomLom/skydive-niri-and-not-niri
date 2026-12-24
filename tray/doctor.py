"""Offline prerequisite checks. Does not open a desktop session or read credentials."""
import argparse
import ctypes
import os
from pathlib import Path
import shutil
import subprocess
import sys

root = Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--before-build", action="store_true")
args = parser.parse_args()
missing = []


def check(ok, description, required=True):
    print(("OK" if ok else "Missing" if required else "Optional"), description)
    if not ok and required:
        missing.append(description)


check(sys.version_info >= (3, 10), "Python 3.10 or newer")
try:
    import gi
    import cairo
    gi.require_version("Gtk", "3.0")
    gi.require_version("GtkLayerShell", "0.1")
    from gi.repository import Gtk, GtkLayerShell
    import skydive
    import bar
except (ImportError, ValueError, OSError) as err:
    check(False, f"GTK 3, AppIndicator, GTK Layer Shell and Pycairo ({err})")
else:
    check(True, "GTK 3, AppIndicator, GTK Layer Shell and Pycairo")
for name in ("pw-record", "pw-play", "ffmpeg"):
    check(shutil.which(name), name)
if shutil.which("ffmpeg"):
    encoders = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True)
    check(b"libopus" in encoders.stdout, "FFmpeg libopus encoder")
try:
    ctypes.CDLL("libwebrtc-audio-processing-2.so.1").WebRtcVad_Create
except (OSError, AttributeError):
    check(False, "Speech detection unavailable. Disable voice timeout or install WebRTC audio processing.", False)
else:
    check(True, "WebRTC speech detection")
if not args.before_build:
    check((root / "bin/bun").is_file() or shutil.which("bun"), "Bun")
    check((root / "node_modules/werift").is_dir(), "Bun dependencies")
    for name in ("desktop/skydive-native", "overlay/skydive-ui"):
        path = root / "native" / name
        if not os.access(path, os.X_OK):
            check(False, name)
            continue
        result = subprocess.run(["ldd", path], env=dict(os.environ, LC_ALL="C"), capture_output=True, text=True)
        absent = [line.strip() for line in result.stdout.splitlines() if "not found" in line]
        check(not result.returncode and not absent, " ".join([name, *absent]))
    check(bool(os.environ.get("WAYLAND_DISPLAY")), "Wayland session for launch", False)
    check(shutil.which("codex") or (Path.home()/".local/bin/codex").is_file(), "Codex CLI for allowance display", False)
    print("Sign-in, service access, permissions and local dictation are separate checks.")
if missing:
    sys.exit("See docs/install.md for prerequisites.")
