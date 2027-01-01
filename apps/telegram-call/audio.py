"""The audio a call carries: 16-bit mono PCM at 48 kHz, in 10 ms frames."""
import array
import math
import subprocess
import wave

RATE = 48_000
FRAME_SECONDS = 0.01
FRAME_BYTES = int(RATE * FRAME_SECONDS) * 2


def tone(hertz, seconds, volume=0.3):
    """A sine tone, faded in and out over 20 ms so it doesn't click."""
    total = int(RATE * seconds)
    fade = int(RATE * 0.02)
    return array.array(
        "h",
        (
            int(32767 * volume * min(1, i / fade, (total - i) / fade) * math.sin(2 * math.pi * hertz * i / RATE))
            for i in range(total)
        ),
    ).tobytes()


def silence(seconds):
    return bytes(int(RATE * seconds) * 2)


def chime():
    return tone(523, 0.4) + tone(659, 0.4) + tone(784, 0.8)


def load_clip(path):
    """Any audio file ffmpeg can read, as PCM."""
    done = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-f", "s16le", "-ac", "1", "-ar", str(RATE), "-"],
        capture_output=True,
    )
    if done.returncode or not done.stdout:
        raise SystemExit(f"ffmpeg could not read {path}: {done.stderr.decode(errors='replace').strip()}")
    return done.stdout


def frames(pcm):
    """The PCM in whole frames, the last one filled out with silence."""
    for at in range(0, len(pcm), FRAME_BYTES):
        yield pcm[at : at + FRAME_BYTES].ljust(FRAME_BYTES, b"\0")


def open_recording(path):
    out = wave.open(str(path), "wb")
    out.setnchannels(1)
    out.setsampwidth(2)
    out.setframerate(RATE)
    return out
