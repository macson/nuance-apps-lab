"""The audio a call carries: 16-bit mono PCM at 48 kHz, in 10 ms frames."""
import array
import math
import subprocess
import wave

import numpy as np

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


def level(frame):
    """How loud a frame is, in dB below full scale (-100 for silence)."""
    samples = np.frombuffer(frame, "<i2").astype(np.float32)
    power = float(np.mean(samples * samples)) if len(samples) else 0.0
    return max(-100.0, 10 * math.log10(power / 32768**2)) if power else -100.0


class Resampler:
    """Changes the sample rate of a stream, piece by piece, with no seams.

    A low-pass filter goes before the rate drops and after it rises, so
    nothing folds back into the voice as a whistle. It delays the sound by
    about a millisecond.
    """

    def __init__(self, source, target):
        shared = math.gcd(source, target)
        self.up, self.down = target // shared, source // shared
        widest = max(self.up, self.down)
        half = 16 * widest
        at = np.arange(-half, half + 1)
        # The cut-off sits a little below the lower rate's limit.
        taps = np.sinc(at * 0.9 / widest) * np.blackman(len(at))
        self.taps = (taps * self.up / taps.sum()).astype(np.float32)
        self.past = np.zeros(len(self.taps) - 1, np.float32)
        self.phase = 0
        self.odd = b""

    def __call__(self, pcm):
        if self.up == self.down:
            return pcm
        pcm = self.odd + pcm
        whole = len(pcm) // 2 * 2
        pcm, self.odd = pcm[:whole], pcm[whole:]
        if not pcm:
            return b""
        samples = np.frombuffer(pcm, "<i2").astype(np.float32)
        spread = np.zeros(len(samples) * self.up, np.float32)
        spread[:: self.up] = samples
        joined = np.concatenate([self.past, spread])
        smooth = np.convolve(joined, self.taps, "valid")
        self.past = joined[len(joined) - len(self.past) :]
        out = smooth[self.phase :: self.down]
        self.phase = (self.phase - len(smooth)) % self.down
        return np.clip(np.rint(out), -32768, 32767).astype("<i2").tobytes()
