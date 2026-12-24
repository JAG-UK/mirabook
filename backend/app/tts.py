"""Paragraph-sized text-to-speech for audiobook mode.

Piper runs on CPU (onnxruntime), so it never fights the translation model for
VRAM. Synthesis is synchronous and CPU-bound — routes call it via
run_in_threadpool. The voice is downloaded once into {data_dir}/tts-voices/.
"""

import io
import threading
import wave
from pathlib import Path

from app.config import get_settings

_voice = None
_voice_lock = threading.Lock()  # ponytail: one global voice + lock; per-voice cache if languages are ever added


def _load():
    """Lazy singleton: download (once) and load the configured Piper voice."""
    global _voice
    if _voice is None:
        with _voice_lock:
            if _voice is None:
                # Deferred so the app (and tests) import fine without piper installed.
                from piper_tts.download_voices import download_voice
                from piper_tts.voice import PiperVoice

                settings = get_settings()
                voices_dir = Path(settings.data_dir) / "tts-voices"
                # piper stages its download inside voices_dir, so it must exist first
                voices_dir.mkdir(parents=True, exist_ok=True)
                name = download_voice(settings.tts_voice, voices_dir)  # no-op if already on disk
                _voice = PiperVoice.load(
                    voices_dir / f"{name}.onnx", voices_dir / f"{name}.onnx.json"
                )
    return _voice


def synthesize(text: str) -> bytes:
    """Render one block of text to MP3 (WAV if lameenc is unavailable).
    Synchronous and CPU-bound — call from a threadpool, not the event loop."""
    from piper_tts.config import SynthesisConfig  # deferred: tests import without piper

    voice = _load()
    # length_scale is the inverse of the configured speed multiplier: >1 is slower.
    speed = get_settings().tts_speed
    pcm = b"".join(
        chunk.audio_int16_bytes
        for chunk in voice.synthesize(text, SynthesisConfig(length_scale=1.0 / speed))
    )
    try:
        import lameenc
    except ImportError:
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(voice.config.sample_rate)
            w.writeframes(pcm)
        return buf.getvalue()
    enc = lameenc.Encoder()
    enc.set_bit_rate(48)
    enc.set_in_sample_rate(voice.config.sample_rate)
    enc.set_channels(1)
    enc.set_quality(2)  # 2 = best quality, 7 = smallest
    return enc.encode(pcm) + enc.flush()