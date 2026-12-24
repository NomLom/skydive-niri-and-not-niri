"""Manage Skydive Voice snapshots in this user's data directory."""
import argparse
import os
from pathlib import Path
import subprocess
import sys

data = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
builds = data / "skydive-niri/builds"
menu = data / "applications/skydive-niri-voice.desktop"


def installed():
    if not menu.is_file():
        return None
    for line in menu.read_text().splitlines():
        if line.startswith("Icon="):
            return Path(line[5:]).parent.parent
    return None


def select(name):
    if name is None:
        path = installed()
    elif name == Path(name).name and name not in ("", ".", ".."):
        path = builds / name
    else:
        path = None
    if not path or path.parent != builds or path.is_symlink() or not (path / "REVISION").is_file():
        sys.exit("No matching build. Run python3 scripts/builds.py list and copy a build name.")
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["list", "check", "use", "shortcut"])
    parser.add_argument("name", nargs="?", help="Build name from list. Defaults to the menu build.")
    args = parser.parse_args()
    if args.action == "list":
        print("Build name and commit (* marks the menu target)")
        current = installed()
        for stamp in sorted(builds.glob("*/REVISION"), key=lambda f: f.stat().st_mtime, reverse=True):
            print("*" if stamp.parent == current else " ", stamp.parent.name, stamp.read_text().strip())
        return
    path = select(args.name)
    print(path, flush=True)
    subprocess.run([sys.executable, "-B", "tray/doctor.py"], cwd=path, check=True)
    if args.action != "check":
        options = ["--desktop"] if args.action == "shortcut" else []
        subprocess.run([sys.executable, "-B", "tray/install.py", "--replace-managed", *options],
                       cwd=path, check=True)


if __name__ == "__main__":
    main()
