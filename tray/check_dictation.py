"""Probe only local components. Output is restricted to fixed labels and versions."""
import json
import os
import sys
from pathlib import Path

# Respect existing user-managed caches. Our optional installer pins its own revision.
model_args = ({"revision": "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66"}
              if (Path(sys.prefix) / ".skydive-pinned-model").is_file() else {})

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
info = {"Python": ".".join(map(str, sys.version_info[:3])), "NumPy": "missing",
        "faster-whisper": "missing", "Whisper base": "unchecked"}
try:
    import numpy
    info["NumPy"] = "ready"
    from faster_whisper import WhisperModel
    info["faster-whisper"] = "ready"
    info["Whisper base"] = "not cached or unable to load"
    model = WhisperModel("base", device="cpu", compute_type="int8",
                         local_files_only=True, cpu_threads=2, **model_args)
    list(model.transcribe(numpy.zeros(16000, dtype=numpy.float32),
                          language="en", vad_filter=True)[0])
    info["Whisper base"] = "ready"
except ImportError:
    pass
except Exception:
    if info["faster-whisper"] != "ready":
        info["faster-whisper"] = "failed to load"
print(json.dumps(info))
