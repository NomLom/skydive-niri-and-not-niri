"""Run with dbus-run-session -- python3 -B tray/test_controls.py. No Skydive worker."""
import subprocess
import sys
import time
from types import SimpleNamespace
from unittest.mock import patch

from skydive import Tray, GLib, Gtk, choices, logical_size, PRESETS

fake = """
import sys
assert input() == 'start'
if sys.argv[1] == 'fail': sys.exit(1)
print('streaming', flush=True)
for command in sys.stdin:
    if command.strip() == 'stop':
        if sys.argv[1] == 'hang': continue
        sys.exit(0)
    print('muted', flush=True)
"""
children = []
modes = iter(["fail", "ok", "hang", "ok", "ok", "ok"])
caps = []


def spawn(cap):
    caps.append(cap)
    p = subprocess.Popen([sys.executable, "-c", fake, next(modes)], start_new_session=True,
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
    children.append(p)
    return p


def display(*sizes):
    return SimpleNamespace(
        __gtype__=SimpleNamespace(name="GdkWaylandDisplay"),
        get_n_monitors=lambda: len(sizes),
        get_monitor=lambda i: SimpleNamespace(get_geometry=lambda: SimpleNamespace(
            width=sizes[i][0], height=sizes[i][1])),
    )


assert logical_size(None) is None
assert logical_size(display()) is None
assert logical_size(display((1920, 1080), (2560, 1440))) is None
assert logical_size(display((5297, 1490))) == (5297, 1490)
assert all("≤" in label and "×" not in label for label in choices(None).values())
wide = choices((5297, 1490))
for cap, ratio, height in [(1280, "0.24", 360), (1920, "0.36", 540), (2560, "0.48", 720),
                           (3072, "0.58", 864), (3840, "0.72", 1080)]:
    assert f"≈{ratio}× ({cap}×{height})" in wide[cap]
assert "≈0.67× (720×1280)" in choices((1080, 1920))[1280]
assert "1× (1920×1080)" in choices((1920, 1080))[1920]
assert "1× (1278×718)" in choices((1279, 719))[1280]
assert "≈0.9997× (3840×2160)" in choices((3841, 2160))[3840]
assert "≈0.9984×" in choices((1282, 720))[1280]
assert "1× (3840×2160)" in choices((3840, 2160))[3840]
assert list(choices((1281, 721))) == [1280]
assert list(choices((1080, 1920))) == [1280, 1920]
assert list(choices((1440, 2560))) == [1280, 1920, 2560]
assert list(choices((1366, 768))) == [1280, 1920]
assert list(choices((3840, 2160))) == list(PRESETS)

busy = True
# No real status notifier or fallback icon on the test desktop.
geometry = patch("skydive.logical_size", return_value=None).start()
with patch("skydive.Indicator"):
    tray = Tray(spawn, lambda: busy)

def wait(state):
    end = time.monotonic() + 9
    while tray.state != state:
        assert time.monotonic() < end, (state, tray.state)
        GLib.MainContext.default().iteration(False)
        time.sleep(.01)

tray.presets[3072].activate()
for size, cap in [((1024, 768), 1280), ((1280, 720), 1280), ((1920, 1080), 1920),
                  ((2560, 1440), 2560), (None, 3072)]:
    geometry.return_value = size
    tray.refresh_modes()
    assert tray.presets[cap].get_active()
    assert [n for n, b in tray.presets.items() if b.get_visible()] == list(choices(size))
    assert tray.presets[cap].get_sensitive() == (cap != 1280)
    if size:
        assert f"{size[0]}×{size[1]}" in tray.detail.get_label()
        assert tray.presets[cap].get_label() == "Native"
tray.presets[1280].activate()
tray.start()
assert not children and not tray.start_item.get_sensitive()
busy = False
wait("idle")
tray.enabled.set_active(False)
tray.start()
assert tray.state == "disabled" and not children and not tray.start_item.get_sensitive()
assert tray.presets[1920].get_label() == "Medium"
tray.enabled.set_active(True)
tray.start_item.activate()
wait("failed")
assert tray.start_item.get_sensitive() and caps == [1280]
tray.presets[2560].activate()
tray.start_item.activate()
tray.start()
wait("streaming")
assert len(children) == 2 and caps == [1280, 2560]
tray.presets[3072].activate()
assert tray.active_cap == 2560 and tray.presets[3072].get_active()
tray.mic.activate()
wait("muted")
tray.enabled.set_active(False)
tray.stop()
wait("disabled")
assert tray.child is None and children[-1].poll() == 0
tray.enabled.set_active(True)
assert tray.state == "idle" and tray.child is None
tray.start_item.activate()
wait("streaming")
tray.stop()
wait("failed")
assert children[-1].returncode == -9
for cap in (1920, 3840):
    tray.presets[cap].activate()
    tray.start_item.activate()
    wait("streaming")
    assert tray.active_cap == cap and caps[-1] == cap
    tray.stop_item.activate()
    wait("ended")
tray.presets[1280].activate()
tray.start()
wait("streaming")
assert caps == [1280, 2560, 3072, 1920, 3840, 1280]
GLib.idle_add(tray.quit)
Gtk.main()
assert all(p.poll() is not None for p in children) and tray.child is None
print("Busy guard, retry, double start, mute, stop, timeout and quit passed")
