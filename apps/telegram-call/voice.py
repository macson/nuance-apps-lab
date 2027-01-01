"""What talks on the call. `Line` gives each call one `Voice`, an ear and a mouth.

To put a different voice on the line, write another `Voice`. It never touches
Telegram: it reads frames from the ear and says PCM through the mouth, all
16-bit mono at 48 kHz.
"""
import asyncio
import logging
import time
from collections import deque

from audio import FRAME_BYTES, FRAME_SECONDS, level, silence, tone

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


class SoundTest(Voice):
    """Plays a fixed plan of sounds and ignores the caller, to find where sound to a phone is lost.

    First an unbroken sound, then a gap, then a beep a second until the call
    ends. Where the caller stops hearing it says what broke it: the time on
    the call, the gap, or (if they hear it all) the voice that replies.
    """

    UNBROKEN = 30  # seconds
    GAP = 5  # seconds

    async def run(self, ear, mouth):
        two_notes = tone(440, 0.5) + tone(660, 0.5)
        beep = tone(880, 0.3) + silence(0.7)
        log.info("SOUND TEST: unbroken sound for %s s", self.UNBROKEN)
        mouth.say(two_notes * self.UNBROKEN)
        await self._said(mouth)
        log.info("SOUND TEST: silence for %s s", self.GAP)
        await asyncio.sleep(self.GAP)
        log.info("SOUND TEST: a beep a second until the call ends")
        while True:
            mouth.say(beep)
            await self._said(mouth)

    @staticmethod
    async def _said(mouth):
        while mouth.talking:
            await asyncio.sleep(0.005)


class Ear:
    """The caller's sound, a 10 ms frame at a time."""

    LONGEST = 500  # Five seconds. A voice that falls further behind loses the oldest.

    def __init__(self):
        self.waiting = deque(maxlen=self.LONGEST)
        self.more = asyncio.Event()
        self.meter = Meter()

    def hear(self, frame):
        self.waiting.append(frame)
        self.meter(frame)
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
        self.meter = Meter()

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
            self.meter(frame)  # Only what was really sent.
            due += FRAME_SECONDS
            late = time.monotonic() - due
            if late > 0.2:
                due += late  # The machine stalled: carry on from here, don't rush to catch up.
            await asyncio.sleep(max(0, -late))


class SpeechDetector:
    """Tells when the caller starts and stops speaking, by loudness over the room's own noise.

    The room's noise is the quietest tenth of a second of the last five:
    speech always has gaps that long, and a steady noise has none quieter.
    The empty silence before the phone's sound first arrives is not the room's.

    It asks for more, louder and longer, while Mira is talking: a cough, or
    her own voice leaking back from a loudspeaker, should not cut her off.
    """

    OVER_NOISE = 10  # dB
    QUIETEST = -55  # dB; nothing below this is speech
    LOUDEST_NOISE = -25  # dB; a caller this loud is always heard
    TO_LEARN = 3  # tenths of a second to listen to the room before judging
    SURE = 10  # tenths; until then, a room louder than NOISE_AT_FIRST may be a voice
    NOISE_AT_FIRST = -40  # dB
    TO_START = 12  # frames of speech: 120 ms
    TO_END = 60  # frames of quiet: 600 ms
    WHILE_TALKING_OVER_NOISE = 16
    WHILE_TALKING_TO_START = 20

    def __init__(self):
        self.speaking = False
        self._tenth = []
        self._tenths = deque(maxlen=50)
        self._loud = 0
        self._quiet = 0

    @property
    def noise(self):
        most = self.LOUDEST_NOISE if len(self._tenths) >= self.SURE else self.NOISE_AT_FIRST
        return min(most, min(self._tenths, default=most))

    def __call__(self, frame, mira_talking=False):
        """Returns "start", "end" or None."""
        loudness = level(frame)
        if loudness == -100 and not self._tenths:
            self._tenth = []
            return None
        self._tenth.append(loudness)
        if len(self._tenth) == 10:
            self._tenths.append(max(sum(self._tenth) / 10, -80.0))
            self._tenth = []
        if len(self._tenths) < self.TO_LEARN:
            return None
        over = self.WHILE_TALKING_OVER_NOISE if mira_talking and not self.speaking else self.OVER_NOISE
        loud = loudness > max(self.noise + over, self.QUIETEST)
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


class Meter:
    """How many frames went by, and the loudest of them, since it was last read."""

    def __init__(self):
        self.frames, self.loudest = 0, -100.0

    def __call__(self, frame):
        self.frames += 1
        self.loudest = max(self.loudest, level(frame))

    def read(self):
        """Such as `1000 frames, loudest -12 dB`."""
        text = f"{self.frames} frames, " + (f"loudest {self.loudest:.0f} dB" if self.loudest > -100 else "all silent")
        self.__init__()
        return text
