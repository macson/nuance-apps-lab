"""A real call between two lines on this machine, with no Telegram account.

Only Telegram's servers are faked (`Exchange` passes the call's signalling
across). The key exchange, the encrypted connection and the audio are the
library's own.
"""
import array
import asyncio
import math
import os
import sys
import tempfile
import time
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from pytgcalls import PyTgCalls, filters  # noqa: E402
from pytgcalls.exceptions import CallDeclined  # noqa: E402
from pytgcalls.types import ChatUpdate, Device, Direction, ExternalMedia, MediaStream, RawCallUpdate, RecordStream  # noqa: E402
from pytgcalls.types.calls import CallProtocol  # noqa: E402
from telethon import TelegramClient  # noqa: E402
from telethon.sessions import MemorySession  # noqa: E402

from audio import FRAME_SECONDS, RATE, frames, tone  # noqa: E402
from line import MONO, Line  # noqa: E402
from voice import ClipVoice  # noqa: E402

MIRA, BOSS, STRANGER = 1, 2, 3
# RFC 3526 group 14, a 2048-bit safe prime, in place of the one Telegram sends.
PRIME = bytes.fromhex(
    "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DD"
    "EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED"
    "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F"
    "83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B"
    "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA0510"
    "15728E5A8AACAA68FFFFFFFFFFFFFFFF"
)


class Exchange:
    """Telegram's part of a call: passes each side's messages to the other."""

    def __init__(self):
        self.phones = {}
        self.pairs = {}

    def deliver(self, to, sender, status, **rest):
        return self.phones[to].handler(RawCallUpdate(sender, status, **rest))


class Phone:
    """What PyTgCalls asks of a signed-in Telegram client."""

    package_name = "telethon"
    is_connected = True
    no_updates = False

    def __init__(self, exchange, me):
        self.exchange, self.me = exchange, me
        exchange.phones[me] = self

    def add_handler(self, handler):
        self.handler = handler

    async def get_id(self):
        return self.me

    async def resolve_peer(self, peer):
        return peer

    def set_in_call(self, *_):
        pass

    async def get_dhc(self):
        return SimpleNamespace(g=2, p=PRIME, random=os.urandom(256))

    def _later(self, work):
        self.task = asyncio.ensure_future(work)

    def _protocol(self, protocol):
        return CallProtocol(protocol.library_versions, True, [], False, None)

    async def request_call(self, to, g_a_hash, protocol, _video):
        self.exchange.pairs[self.me], self.exchange.pairs[to] = to, self.me
        self._later(self.exchange.deliver(to, self.me, RawCallUpdate.Type.REQUESTED, g_a_or_b=g_a_hash, protocol=self._protocol(protocol)))

    async def accept_call(self, to, g_b, protocol):
        self._later(self.exchange.deliver(to, self.me, RawCallUpdate.Type.ACCEPTED, g_a_or_b=g_b, protocol=self._protocol(protocol)))

    async def confirm_call(self, to, g_a, fingerprint, protocol):
        ours = self._protocol(protocol)
        self._later(self.exchange.deliver(to, self.me, RawCallUpdate.Type.CONFIRMED, g_a_or_b=g_a, protocol=ours, fingerprint=fingerprint))
        return ours

    async def send_signaling(self, to, data):
        await self.exchange.deliver(to, self.me, RawCallUpdate.Type.SIGNALING_DATA, signaling_data=data)

    async def discard_call(self, to, _missed):
        if self.exchange.pairs.pop(self.me, None) is None:
            return
        self.exchange.pairs.pop(to, None)
        for phone, other in ((self, to), (self.exchange.phones[to], self.me)):
            self.exchange_task = asyncio.ensure_future(phone.handler(ChatUpdate(other, ChatUpdate.Status.DISCARDED_CALL)))


async def phone(exchange, me):
    calls = PyTgCalls(TelegramClient(MemorySession(), 1, "fake"))
    calls._app = Phone(exchange, me)
    await calls.start()
    return calls


def strength(pcm, hertz):
    """How much of the sound is this one tone, from 0 to 1."""
    samples = array.array("h", pcm)
    turn = 2 * math.pi * hertz / RATE
    a = sum(s * math.cos(turn * i) for i, s in enumerate(samples))
    b = sum(s * math.sin(turn * i) for i, s in enumerate(samples))
    energy = sum(s * s for s in samples)
    return 0 if not energy else 2 * (a * a + b * b) / (len(samples) * energy)


async def until(check, seconds=10):
    end = time.monotonic() + seconds
    while not check():
        if time.monotonic() > end:
            raise AssertionError("timed out")
        await asyncio.sleep(0.05)


class LineTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.exchange = Exchange()
        self.phones = []
        self.mira = await self.phone(MIRA)

    async def asyncTearDown(self):
        # The library can't shut down with a call still open.
        for calls in self.phones:
            for other in await calls._binding.calls():
                await calls._binding.stop(other)

    async def phone(self, who):
        calls = await phone(self.exchange, who)
        self.phones.append(calls)
        return calls

    def line(self, **options):
        return Line(self.mira, **{"allowed": {BOSS}, "voice": lambda: ClipVoice(tone(440, 2)), "recordings": self.folder.name, **options})

    async def ring(self, who):
        """Call Mira; returns the phone and a buffer of what it hears."""
        calls = await self.phone(who)
        heard = bytearray()

        async def hear(_calls, update):
            for frame in update.frames:
                heard.extend(frame.frame)

        calls.add_handler(hear, filters.stream_frame(Direction.INCOMING, Device.MICROPHONE))
        await calls.play(MIRA, MediaStream(ExternalMedia.AUDIO, audio_parameters=MONO))
        await calls.record(MIRA, RecordStream(audio=True, audio_parameters=MONO))
        return calls, heard

    async def test_plays_the_clip_and_records_the_caller(self):
        line = self.line()
        calls, heard = await self.ring(BOSS)
        due = time.monotonic()
        for frame in frames(tone(1000, 2.5)):
            await calls.send_frame(MIRA, Device.MICROPHONE, frame)
            due += FRAME_SECONDS
            await asyncio.sleep(max(0, due - time.monotonic()))
        path = line.current.path
        await calls.leave_call(MIRA)
        await until(lambda: line.current is None)

        with wave.open(str(path)) as recording:
            self.assertEqual((recording.getframerate(), recording.getnchannels()), (RATE, 1))
            recorded = recording.readframes(recording.getnframes())
        second = RATE * 2
        self.assertGreater(len(recorded), 2 * second)
        self.assertGreater(strength(recorded[second : 2 * second], 1000), 0.9)
        self.assertGreater(len(heard), 2 * second)
        self.assertGreater(strength(bytes(heard[second : int(1.5 * second)]), 440), 0.9)

    async def test_declines_a_stranger(self):
        line = self.line()
        with self.assertRaises(CallDeclined):
            await self.ring(STRANGER)
        self.assertIsNone(line.current)
        self.assertEqual(list(Path(self.folder.name).iterdir()), [])

    async def test_declines_a_second_caller_and_keeps_the_first(self):
        line = self.line(allowed={BOSS, STRANGER})
        await self.ring(BOSS)
        with self.assertRaises(CallDeclined):
            await self.ring(STRANGER)
        self.assertEqual(line.current.caller, BOSS)
        await line.close()
        self.assertIsNone(line.current)

    async def test_a_caller_who_gives_up_while_it_connects_frees_the_line(self):
        line = self.line()
        caller = Phone(self.exchange, BOSS)
        caller.add_handler(lambda _update: asyncio.sleep(0))  # Rings, and never completes the key exchange.
        await caller.request_call(MIRA, bytes(32), self.mira._binding.get_protocol(), False)
        await until(lambda: line.current is not None, 2)
        await asyncio.sleep(0.3)
        self.assertIsNotNone(line.current)
        await caller.discard_call(MIRA, False)
        await until(lambda: line.current is None, 2)

    async def test_a_lost_connection_frees_the_line(self):
        line = self.line()
        calls, _heard = await self.ring(BOSS)
        calls._app.discard_call = lambda *_: asyncio.sleep(0)  # Vanishes: Telegram is never told.
        await calls._binding.stop(MIRA)
        await until(lambda: line.current is None, 40)

    async def test_hangs_up_at_the_time_limit(self):
        line = self.line(max_seconds=1)
        await self.ring(BOSS)
        await until(lambda: line.current is None, 5)
        await until(lambda: not self.exchange.pairs, 2)


if __name__ == "__main__":
    unittest.main()
