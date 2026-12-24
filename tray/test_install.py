"""Exercise launcher ownership and rollback without launching the app or opening the portal."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

root = Path(__file__).resolve().parents[1]
with TemporaryDirectory(prefix="toolbar test ") as tmp:
    home = Path(tmp)
    app = home / "applications/skydive-niri-voice.desktop"
    env = dict(os.environ, HOME=tmp, XDG_DATA_HOME=tmp)
    env["PATH"] = tmp + os.pathsep + env["PATH"]
    desktop = home / "Desktop"
    desktop.mkdir()
    finder = home / "xdg-user-dir"
    finder.write_text('#!/bin/sh\necho "$HOME/Desktop"\n')
    finder.chmod(0o755)

    def run(*args, ok=True):
        result = subprocess.run([sys.executable, "-B", *args], capture_output=True, text=True, env=env)
        assert (result.returncode == 0) == ok, (args, result.stderr)
        return result.stdout

    for version in ("first", "second"):
        build = home / "skydive-niri/builds" / version
        (build / "tray").mkdir(parents=True)
        shutil.copyfile(root / "tray/install.py", build / "tray/install.py")
        (build / "REVISION").write_text(version)
        (build / "tray/doctor.py").write_text("pass")
        for binary in ("bin/bun", "native/desktop/skydive-native", "native/overlay/skydive-ui"):
            file = build / binary
            file.parent.mkdir(parents=True, exist_ok=True)
            file.touch(mode=0o755)
    manager = root / "scripts/builds.py"
    install = build / "tray/install.py"
    run(manager, "use", "second")
    assert "second/bin/bun" in app.read_text()
    run(manager, "use", "first")
    assert "* first" in run(manager, "list") and "first/bin/bun" in app.read_text()
    run(manager, "shortcut")
    assert (desktop / app.name).stat().st_mode & 0o100
    run(install, "--desktop", "--remove")
    assert not (desktop / app.name).exists()
    run(install, "--remove")
    run(install, "--remove")
    assert not app.exists()
    app.write_text("someone else's launcher")
    run(install, "--replace-managed", ok=False)
    run(install, "--remove", ok=False)
    assert app.read_text() == "someone else's launcher"
    app.unlink()
    app.symlink_to(home / "elsewhere")
    run(install, "--replace-managed", ok=False)
    assert app.is_symlink()
print("Menu, desktop shortcut, rollback, removal and unrelated launcher protection passed")
