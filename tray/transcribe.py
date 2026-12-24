"""Read one local 16 kHz mono PCM clip. No network, files or session access."""
import os
import sys
from pathlib import Path

# Respect existing user-managed caches. Our optional installer pins its own revision.
model_args = ({"revision": "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66"}
              if (Path(sys.prefix) / ".skydive-pinned-model").is_file() else {})
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
import numpy as np
from faster_whisper import WhisperModel

pcm = sys.stdin.buffer.read(32000 * 60)
samples = np.frombuffer(pcm[:len(pcm) & ~1], dtype="<i2").astype(np.float32) / 32768
if len(samples) >= 3200:
    model = WhisperModel("base", device="cpu", compute_type="int8", cpu_threads=4,
                         local_files_only=True, **model_args)
    segments, _ = model.transcribe(samples, language="en", beam_size=3, vad_filter=True,
                                   vad_parameters={"min_speech_duration_ms": 120})
    print(" ".join(segment.text.strip() for segment in segments).strip())
