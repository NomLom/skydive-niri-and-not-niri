"""Run with dbus-run-session -- python3 -B tray/test_controls.py. No Skydive worker."""
import subprocess
import sys
import time

from unittest.mock import patch

from skydive import Tray, GLib, Gtk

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


busy = True
# No real status notifier or fallback icon on the test desktop.
with patch("skydive.Indicator"):
    tray = Tray(spawn, lambda: busy)

def wait(state):
    end = time.monotonic() + 9
    while tray.state != state:
        assert time.monotonic() < end, (state, tray.state)
        GLib.MainContext.default().iteration(False)
        time.sleep(.01)

tray.start()
assert not children and not tray.start_item.get_sensitive()
busy = False
wait("idle")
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
tray.stop_item.activate()
tray.stop()
wait("ended")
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
