"""Install a per-user KDE menu entry pointing to this checkout."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parent
entry = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "applications/skydive-niri-voice.desktop"
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--desktop", action="store_true", help="Install on the desktop instead of the application menu")
parser.add_argument("--replace-managed", action="store_true", help="Update only a launcher created by this installer")
parser.add_argument("--remove", action="store_true", help="Remove only the managed launcher, preserving builds and data")
args = parser.parse_args()
if args.desktop:
    try:
        desktop = Path(subprocess.check_output(["xdg-user-dir", "DESKTOP"], text=True).strip())
    except (OSError, subprocess.CalledProcessError):
        sys.exit("Could not locate the desktop with xdg-user-dir.")
    if not desktop.is_absolute() or not desktop.is_dir() or desktop.samefile(Path.home()):
        sys.exit("No desktop directory configured.")
    entry = desktop / entry.name
marker = "X-Skydive-Niri-Managed=true"
if entry.is_symlink() or (entry.exists() and
        (not entry.is_file() or marker not in entry.read_text().splitlines())):
    sys.exit(f"Unmanaged launcher, leaving it untouched: {entry}")
if args.remove:
    entry.unlink(missing_ok=True)
    print(f"Launcher removed or already absent: {entry}")
    sys.exit(0)
if entry.exists() and not args.replace_managed:
    sys.exit(f"Launcher exists: {entry}. Use --replace-managed to update it.")
bundled = root.parent / "bin/bun"
bun = str(bundled) if os.access(bundled, os.X_OK) else shutil.which("bun")
if not bun:
    sys.exit("Install Bun and make sure it is on PATH.")
for binary in ("desktop/skydive-native", "overlay/skydive-ui"):
    if not os.access(root.parent / "native" / binary, os.X_OK):
        sys.exit("Run bun install and bun run build first.")


def quoted(path):
    # Desktop Exec fields have their own quoting and field codes.
    value = str(path)
    if any(c in value for c in '\n\r\\`"$'):
        sys.exit("Unsupported character in launcher path")
    return '"' + value.replace("%", "%%") + '"'


command = " ".join(quoted(arg) for arg in (sys.executable, "-B", root / "skydive.py", "--bun", bun))
entry.parent.mkdir(parents=True, exist_ok=True)
content = f"""[Desktop Entry]
{marker}
Type=Application
Name=Skydive Voice
Comment=Control a Skydive voice session from the system tray
Icon={root / 'parachute.png'}
Exec={command}
Terminal=false
StartupNotify=false
Categories=AudioVideo;Audio;
Keywords=Microphone;Voice;Tray;
"""
with tempfile.NamedTemporaryFile(mode="w", dir=entry.parent, suffix=".desktop",
                                 encoding="utf-8", delete=False) as out:
    tmp = Path(out.name)
    out.write(content)
try:
    if shutil.which("desktop-file-validate"):
        subprocess.run(["desktop-file-validate", tmp], check=True)
    tmp.chmod(0o755 if args.desktop else 0o644)
    if args.replace_managed:
        tmp.replace(entry)
    else:
        os.link(tmp, entry)
finally:
    tmp.unlink(missing_ok=True)
print(f"Installed {entry}")
