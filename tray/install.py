"""Install a per-user KDE menu entry pointing to this checkout."""
import os
from pathlib import Path
import shutil
import sys

root = Path(__file__).resolve().parent
entry = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "applications/skydive-niri-voice.desktop"
if entry.exists():
    sys.exit(f"Refusing to overwrite {entry}")
bun = shutil.which("bun")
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
with entry.open("x", encoding="utf-8") as out:
    out.write(f"""[Desktop Entry]
Type=Application
Name=Skydive Voice
Comment=Control a Skydive voice session from the system tray
Icon={root / 'parachute.png'}
Exec={command}
Terminal=false
StartupNotify=false
Categories=AudioVideo;Audio;
Keywords=Microphone;Voice;Tray;
""")
print(f"Installed {entry}. Remove this file to uninstall.")
