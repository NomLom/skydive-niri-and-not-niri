"""Click once to record locally, again to insert a draft."""
import os
from pathlib import Path
import subprocess
import sys
import threading
from gi.repository import Gtk, GLib

ROOT = Path(__file__).resolve().parents[1]

def interpreter():
    local = ROOT / ".lab/dictation-env/bin/python"
    return os.environ.get("SKYDIVE_DICTATION_PYTHON") or (str(local) if local.exists() else sys.executable)


class Dictation:
    def __init__(self, bar):
        self.bar = bar
        self.button = Gtk.Button()
        self.button.set_focus_on_click(False)
        self.button.connect("clicked", self.toggle)
        self.proc = None
        self.busy = False
        self.notice = ""
        self.cancelled = False
        self.icon(False)
        bar.connect("hide", lambda *_: self.cancel())

    def icon(self, recording):
        name = "media-playback-stop-symbolic" if recording else "audio-input-microphone-symbolic"
        self.button.set_image(Gtk.Image.new_from_icon_name(name, Gtk.IconSize.BUTTON))
        self.button.set_name("recording" if recording else "dictate")
        self.button.set_tooltip_text("Finish local dictation" if recording else "Dictate into draft · local Whisper")

    def cancel(self):
        if self.busy:
            self.cancelled = True
            if self.proc:
                self.proc.terminate()

    def toggle(self, *_):
        if self.proc:
            self.proc.terminate()
            self.button.set_sensitive(False)
            return
        if self.busy or self.bar.tray.state in ("streaming","waiting","opening","closing"):
            return
        self.cancelled = False
        try:
            self.proc = subprocess.Popen(["pw-record","--raw","--rate","16000","--channels","1",
                                          "--format","s16","-"], stdout=subprocess.PIPE,
                                         stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
        except OSError:
            self.message("Mic failed")
            return
        self.busy = True
        self.icon(True)
        self.notice = "Dictating"
        self.bar.activity()
        threading.Thread(target=self.capture, args=(self.proc,), daemon=True).start()

    def capture(self, proc):
        try:
            try:
                audio, _ = proc.communicate(timeout=60)
            except subprocess.TimeoutExpired:
                proc.kill()
                audio, _ = proc.communicate()
            GLib.idle_add(self.processing)
            if self.cancelled or not audio:
                GLib.idle_add(self.done, "", "No audio")
                return
            result = subprocess.run([interpreter(), "-I", str(ROOT / "tray/transcribe.py")],
                                    input=audio, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    check=True, timeout=45)
            GLib.idle_add(self.done, result.stdout.decode().strip(), "No speech")
        except (OSError, subprocess.SubprocessError, UnicodeError):
            GLib.idle_add(self.done, "", "STT failed")

    def processing(self):
        self.proc = None
        self.button.set_sensitive(False)
        self.notice = "Transcribing…"

    def message(self, text):
        self.notice = text
        def clear():
            if not self.busy:
                self.notice = ""
        GLib.timeout_add(2500, clear)

    def done(self, text, error):
        self.proc = None
        self.busy = False
        self.icon(False)
        self.notice = ""
        self.bar.activity()
        if self.cancelled:
            return
        if not text:
            self.message(error)
            return
        entry = self.bar.entry
        draft = entry.get_text()
        combined = draft + (" " if draft and not draft[-1].isspace() else "") + text
        entry.set_text(combined)
        entry.set_position(-1)
        if len(combined) > entry.get_max_length():
            self.message("Draft full")
        entry.grab_focus()
