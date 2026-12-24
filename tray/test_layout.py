"""Verify GTK allocations without connecting a voice worker."""
from pathlib import Path
from unittest.mock import patch
import tempfile
from skydive import Tray, GLib, Gtk
from bar import Bar

with tempfile.TemporaryDirectory() as d, patch("skydive.Indicator"):
    tray = Tray(busy=lambda: False, preference=Path(d)/"auto-review")
    bar = tray.bar = Bar(tray)
    GLib.source_remove(bar.timer)
    GLib.source_remove(tray.timer)
    bar.hide()
    row = bar.get_child()
    def positions():
        width = row.get_preferred_width()[1]
        rect = row.get_allocation()
        rect.x, rect.y, rect.width, rect.height = 0, 0, width, 56
        row.size_allocate(rect)
        return width, tuple((w.get_allocation().x, w.get_allocation().width)
                            for w in (bar.send_button, bar.clock, bar.mic, bar.stop))
    expected = positions()
    for _ in range(30):
        bar.clock.clicked()
        bar.update()
        assert positions() == expected, (expected, positions(), bar.status)
    for value in ("Offline", "Sharing · 15s", "Listening", "Transcribing…",
                  "Text idle · 86400s", "Mic unavailable", "Timers not saved", "x"*120):
        bar.entry.set_text("a long draft " * 30)
        bar.update_send(value,"error",0.)
        assert positions() == expected, (expected, positions(), value)
    assert all(w > 10 for _, w in expected[1])
    print("Stable toolbar and button positions", expected)
    bar.destroy()
