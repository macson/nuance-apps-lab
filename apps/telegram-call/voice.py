"""What talks on the call. `Line` gives each call one `Voice`, an ear and a mouth.

To put a different voice on the line, write another `Voice`. It never touches
Telegram: it reads frames from the ear and says PCM through the mouth, all
16-bit mono at 48 kHz.
"""
import asyncio
import logging
import time
from collections import deque

from audio import FRAME_BYTES, FRAME_SECONDS, level

log = logging.getLogger("voice")


class Voice:
    """One call's voice. Make a new one for each call."""

    async def open(self):
        """Get ready, before the call is answered. If this fails, the call is declined."""

    async def run(self, ear, mouth):
        """Talk. It is cancelled when the call ends; returning hangs up."""
        raise NotImplementedError

    async def close(self):
        """Let go of whatever `open` took."""


class ClipVoice(Voice):
    """Plays one clip, then only listens."""

    def __init__(self, clip):
        self.clip = clip

    async def run(self, ear, mouth):
        mouth.say(self.clip)
        async for _frame in ear:
            pass


class Ear:
    """The caller's sound, a 10 ms frame at a time."""

    LONGEST = 500  # Five seconds. A voice that falls further behind loses the oldest.

    def __init__(self):
        self.waiting = deque(maxlen=self.LONGEST)
        self.more = asyncio.Event()

    def hear(self, frame):
        self.waiting.append(frame)
        self.more.set()

    def __aiter__(self):
        return self

    async def __anext__(self):
        while not self.waiting:
            self.more.clear()
            await self.more.wait()
        return self.waiting.popleft()


class Mouth:
    """What the caller hears. It sends one frame every 10 ms, silence when there is nothing to say.

    Only the clock lets sound out, however fast it is given, so `hush` can
    still take back everything the caller has not heard yet.
    """

    def __init__(self, send):
        self._send = send
        self._left = bytearray()

    @property
    def talking(self):
        return bool(self._left)

    def say(self, pcm):
        self._left += pcm

    def hush(self):
        """Stop now. Returns how many seconds were left unsaid."""
        unsaid = len(self._left) / FRAME_BYTES * FRAME_SECONDS
        self._left.clear()
        return unsaid

    async def run(self):
        due = time.monotonic()
        while True:
            frame = bytes(self._left[:FRAME_BYTES])
            del self._left[:FRAME_BYTES]
            await self._send(frame.ljust(FRAME_BYTES, b"\0"))
            due += FRAME_SECONDS
            late = time.monotonic() - due
            if late > 0.2:
                due += late  # The machine stalled: carry on from here, don't rush to catch up.
            await asyncio.sleep(max(0, -late))


class SpeechDetector:
    """Tells when the caller starts and stops speaking, by loudness over the room's own noise.

    It asks for more, louder and longer, while Mira is talking: a cough, or
    her own voice leaking back from a loudspeaker, should not cut her off.
    """

    OVER_NOISE = 12  # dB
    QUIETEST = -48  # dB; nothing below this is speech
    TO_START = 12  # frames of speech: 120 ms
    TO_END = 60  # frames of quiet: 600 ms
    WHILE_TALKING_OVER_NOISE = 18
    WHILE_TALKING_TO_START = 20

    def __init__(self):
        self.noise = -60.0
        self.speaking = False
        self._loud = 0
        self._quiet = 0

    def __call__(self, frame, mira_talking=False):
        """Returns "start", "end" or None."""
        loudness = level(frame)
        over = self.WHILE_TALKING_OVER_NOISE if mira_talking and not self.speaking else self.OVER_NOISE
        loud = loudness > max(self.noise + over, self.QUIETEST)
        # The noise estimate falls quickly, rises more slowly, and barely moves for speech.
        self.noise += (loudness - self.noise) * (0.1 if loudness < self.noise else 0.001 if loud else 0.02)
        self.noise = max(self.noise, -80.0)
        if not self.speaking:
            self._loud = self._loud + 1 if loud else max(0, self._loud - 2)
            if self._loud >= (self.WHILE_TALKING_TO_START if mira_talking else self.TO_START):
                self.speaking, self._quiet = True, 0
                return "start"
        else:
            self._quiet = 0 if loud else self._quiet + 1
            if self._quiet >= self.TO_END:
                self.speaking, self._loud = False, 0
                return "end"
        return None
