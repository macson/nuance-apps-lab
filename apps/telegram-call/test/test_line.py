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
from pytgcalls.mtproto.telethon_client import TelethonClient  # noqa: E402
from pytgcalls.types import Device, Direction, ExternalMedia, MediaStream, RecordStream  # noqa: E402
from telethon import TelegramClient  # noqa: E402
from telethon.errors import CallAlreadyDeclinedError  # noqa: E402
from telethon.sessions import MemorySession  # noqa: E402
from telethon.tl import functions, types as tl  # noqa: E402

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
    """Telegram's servers, for calls: answers each side's requests and sends the other its updates.

    It takes and gives Telegram's own message types, so the library's whole
    path from an update to a connected call is the one a live call uses.
    """

    def __init__(self):
        self.clients = {}
        self.pairs = {}  # call id: (who rang, who was rung, what the ringer's phone can do)
        self.asked = []  # The name of every request, in order.
        self.tasks = set()

    def tell(self, who, update):
        for _builder, handler in self.clients[who]._event_builders:
            task = asyncio.ensure_future(handler(update))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)

    async def answer(self, me, request):
        kind = type(request).__name__
        self.asked.append(kind)
        if kind == "GetDhConfigRequest":
            return tl.messages.DhConfig(g=2, p=PRIME, version=1, random=os.urandom(256))
        if kind == "RequestCallRequest":
            to = request.user_id.user_id
            call = len(self.asked)
            self.pairs[call] = (me, to)
            common = dict(id=call, access_hash=7, date=None, admin_id=me, participant_id=to, protocol=request.protocol)
            self.tell(to, tl.UpdatePhoneCall(tl.PhoneCallRequested(g_a_hash=request.g_a_hash, **common)))
            return SimpleNamespace(phone_call=tl.PhoneCallWaiting(**common))
        call = request.peer.id
        if call not in self.pairs:
            raise CallAlreadyDeclinedError(request)
        ringer, rung = self.pairs[call]
        other = rung if me == ringer else ringer
        common = dict(id=call, access_hash=7, date=None, admin_id=ringer, participant_id=rung)
        if kind == "AcceptCallRequest":
            self.tell(ringer, tl.UpdatePhoneCall(tl.PhoneCallAccepted(g_b=request.g_b, protocol=request.protocol, **common)))
        elif kind == "ConfirmCallRequest":
            ready = tl.PhoneCall(
                g_a_or_b=request.g_a, key_fingerprint=request.key_fingerprint, protocol=request.protocol,
                connections=[], start_date=None, p2p_allowed=True, **common,
            )
            self.tell(rung, tl.UpdatePhoneCall(ready))
            return SimpleNamespace(phone_call=ready)
        elif kind == "SendSignalingDataRequest":
            self.tell(other, tl.UpdatePhoneCallSignalingData(phone_call_id=call, data=request.data))
        elif kind == "DiscardCallRequest":
            del self.pairs[call]
            for who in (ringer, rung):
                self.tell(who, tl.UpdatePhoneCall(tl.PhoneCallDiscarded(id=call, reason=request.reason)))


async def phone(exchange, me):
    """A signed-in Telegram client, but for the network."""
    client = TelegramClient(MemorySession(), 1, "fake")

    async def itself():
        return SimpleNamespace(id=me)

    async def peer(who):
        return tl.InputPeerUser(who, 7)

    client.is_connected = lambda: True
    client.get_me = itself
    client.get_input_entity = peer
    client._call = lambda _sender, request, **_: exchange.answer(me, request)
    exchange.clients[me] = client
    calls = PyTgCalls(client)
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
        # Rings, and never completes the key exchange.
        self.exchange.clients[BOSS] = SimpleNamespace(_event_builders=[])
        ours = TelethonClient.parse_protocol(self.mira._binding.get_protocol())
        ring = functions.phone.RequestCallRequest(user_id=tl.InputUser(MIRA, 7), g_a_hash=bytes(32), protocol=ours)
        call = (await self.exchange.answer(BOSS, ring)).phone_call
        await until(lambda: line.current is not None, 2)
        await asyncio.sleep(0.3)
        self.assertIsNotNone(line.current)
        hang_up = functions.phone.DiscardCallRequest(tl.InputPhoneCall(call.id, 7), 0, tl.PhoneCallDiscardReasonHangup(), 0)
        await self.exchange.answer(BOSS, hang_up)
        await until(lambda: line.current is None, 2)

    async def test_a_lost_connection_frees_the_line(self):
        line = self.line()
        calls, _heard = await self.ring(BOSS)
        await calls._binding.stop(MIRA)
        await until(lambda: line.current is None, 40)

    async def test_hangs_up_at_the_time_limit(self):
        line = self.line(max_seconds=1)
        await self.ring(BOSS)
        await until(lambda: line.current is None, 5)
        await until(lambda: not self.exchange.pairs, 2)


if __name__ == "__main__":
    unittest.main()
