"""The live voice: resampling, hearing speech, and a whole call with the stand-in service."""
import asyncio
import json
import random
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import numpy as np  # noqa: E402
from aiohttp import WSMsgType, web  # noqa: E402
from aiohttp.test_utils import TestServer  # noqa: E402
from pytgcalls.types import Device  # noqa: E402

import stand_in  # noqa: E402
from audio import FRAME_BYTES, FRAME_SECONDS, RATE, Resampler, frames, level, silence, tone  # noqa: E402
from test_line import BOSS, MIRA, LineTest, strength, until  # noqa: E402
from voice import Ear, Mouth, SpeechDetector  # noqa: E402
from voice_service import ServiceVoice  # noqa: E402

CallCase = LineTest
del LineTest  # Its tests run from test_line.py.


class ResamplerTest(unittest.TestCase):
    def through(self, source, target, hertz):
        at = np.arange(source)
        pcm = (8000 * np.sin(2 * np.pi * hertz * at / source)).astype("<i2").tobytes()
        whole = Resampler(source, target)(pcm)
        pieces, resample = b"", Resampler(source, target)
        random.seed(1)
        while pcm:
            size = random.randint(1, 999)  # Odd sizes split samples in half.
            pieces, pcm = pieces + resample(pcm[:size]), pcm[size:]
        self.assertEqual(pieces, whole)
        self.assertAlmostEqual(len(whole) / 2, target, delta=2)
        out = np.frombuffer(whole, "<i2")[200:-200].astype(float)
        turn = 2j * np.pi * hertz * np.arange(len(out)) / target
        return abs(np.mean(out * np.exp(-turn))) * 2 / 8000, np.sqrt(np.mean(out**2)) * 2**0.5 / 8000

    def test_keeps_a_voice_and_has_no_seams(self):
        for source, target in ((48000, 16000), (24000, 48000), (16000, 24000), (48000, 48000)):
            with self.subTest(source=source, target=target):
                kept, all_sound = self.through(source, target, 1000)
                self.assertAlmostEqual(kept, 1, delta=0.02)
                self.assertAlmostEqual(all_sound, 1, delta=0.02)

    def test_drops_what_the_lower_rate_cannot_carry(self):
        self.assertLess(self.through(48000, 16000, 12000)[1], 0.01)


class SpeechDetectorTest(unittest.TestCase):
    def hear(self, *parts, mira_talking=False):
        """Feeds (loudness in dB, seconds) of noise; returns [(event, seconds)]."""
        detect, events, count, noise = SpeechDetector(), [], 0, np.random.default_rng(1)
        for loudness, seconds in parts:
            for _ in range(int(seconds / FRAME_SECONDS)):
                frame = (noise.normal(0, 32768 * 10 ** (loudness / 20), FRAME_BYTES // 2)).clip(-32768, 32767).astype("<i2").tobytes()
                event = detect(frame, mira_talking)
                count += 1
                if event:
                    events.append((event, count * FRAME_SECONDS))
        return events

    def test_speech_starts_and_ends(self):
        (start, began), (end, ended) = self.hear((-65, 1), (-25, 1), (-65, 1))
        self.assertEqual((start, end), ("start", "end"))
        self.assertAlmostEqual(began, 1.12, delta=0.02)
        self.assertAlmostEqual(ended, 2.6, delta=0.02)

    def test_hears_a_quiet_caller_and_one_in_a_noisy_room(self):
        for room, voice in ((-75, -48), (-45, -28), (-35, -18)):
            with self.subTest(room=room):
                self.assertEqual([one for one, _ in self.hear((room, 1), (voice, 1), (room, 1))], ["start", "end"])

    def test_hears_a_first_word_that_follows_silence(self):
        self.assertEqual([one for one, _ in self.hear((-200, 1), (-20, 1), (-200, 1))], ["start", "end"])

    def test_ignores_a_steady_noise_a_cough_and_a_leak(self):
        for room in (-60, -50, -40, -32):
            self.assertEqual(self.hear((-200, 0.5), (room, 20)), [])
            self.assertEqual(self.hear((room, 5), mira_talking=True), [])
        self.assertEqual(self.hear((-65, 1), (-20, 0.08), (-65, 1)), [])
        self.assertEqual(self.hear((-55, 2), (-40, 2), mira_talking=True), [])

    def test_a_short_pause_is_not_the_end(self):
        self.assertEqual(len(self.hear((-65, 1), (-25, 1), (-65, 0.3), (-25, 1))), 1)


class LouderTest(unittest.TestCase):
    def test_a_quiet_voice_comes_back_at_a_normal_loudness(self):
        for volume in (0.002, 0.02, 0.9):
            quiet = Resampler(RATE, 16000)(tone(300, 1, volume) + silence(0.6))
            self.assertAlmostEqual(level(stand_in.louder(quiet)[8000:16000]), stand_in.LOUDNESS, delta=1.5)
        self.assertEqual(stand_in.louder(bytes(3200)), bytes(3200))


class LateReplyTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_reply_that_begins_while_they_still_speak_is_not_heard(self):
        got = []

        async def eager(request):
            socket = web.WebSocketResponse()
            await socket.prepare(request)
            async for message in socket:
                if message.type == WSMsgType.TEXT:
                    got.append(json.loads(message.data)["type"])
                    if got[-1] == "speech.start":
                        await socket.send_json({"type": "reply.start"})
                        await socket.send_bytes(bytes(4800))
            return socket

        app = web.Application()
        app.router.add_get("/", eager)
        server = TestServer(app)
        await server.start_server()
        self.addAsyncCleanup(server.close)
        voice, ear, mouth = ServiceVoice(str(server.make_url("/"))), Ear(), Mouth(None)
        await voice.open()
        self.addAsyncCleanup(voice.close)
        talk = asyncio.create_task(voice.run(ear, mouth))
        for frame in frames(tone(500, 0.6)):
            ear.hear(frame)
        await until(lambda: "interrupt" in got, 2)
        await asyncio.sleep(0.1)
        self.assertEqual(got, ["speech.start", "interrupt"])
        self.assertFalse(mouth.talking)
        talk.cancel()
        await asyncio.gather(talk, return_exceptions=True)


class VoiceCallTest(CallCase):
    """Real encrypted calls, as in test_line.py, with the stand-in service talking."""

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.url, stop = await stand_in.start()
        self.addAsyncCleanup(stop)

    async def call(self, **options):
        line = self.line(**{"voice": lambda: ServiceVoice(self.url), **options})
        calls, heard = await self.ring(BOSS)

        async def speak(pcm):
            due = time.monotonic()
            for frame in frames(pcm):
                await calls.send_frame(MIRA, Device.MICROPHONE, frame)
                due += FRAME_SECONDS
                await asyncio.sleep(max(0, due - time.monotonic()))

        return line, calls, heard, speak

    def loud(self, heard, seconds=0.1):
        return level(bytes(heard[-int(RATE * seconds) * 2 :])) > -45

    async def test_says_back_what_the_caller_said(self):
        line, calls, heard, speak = await self.call()
        await speak(silence(0.5) + tone(700, 1.5) + silence(0.5))
        quiet = asyncio.create_task(speak(silence(4)))
        await until(lambda: self.loud(heard), 3)
        start = len(heard)
        await until(lambda: len(heard) > start + RATE * 2, 3)
        self.assertGreater(strength(bytes(heard[start + RATE // 2 * 2 : start + RATE * 2]), 700), 0.9)
        quiet.cancel()
        await line.close()

    async def test_stops_when_the_caller_speaks_over_it_then_answers_that(self):
        line, calls, heard, speak = await self.call()
        await speak(silence(0.5) + tone(700, 4) + silence(0.5))
        quiet = asyncio.create_task(speak(silence(1)))
        await until(lambda: self.loud(heard), 3)
        await quiet  # About a second into a reply of four.
        self.assertTrue(self.loud(heard))
        cut_in = time.monotonic()
        over = asyncio.create_task(speak(tone(1200, 1) + silence(2.5)))
        await until(lambda: not self.loud(heard, 0.05), 3)
        took = time.monotonic() - cut_in
        print(f"\nstopped {took * 1000:.0f} ms after the caller began to speak over it")
        self.assertLess(took, 0.6)
        await asyncio.sleep(0.3)
        self.assertFalse(self.loud(heard, 0.25))  # And stays stopped.
        await until(lambda: self.loud(heard), 3)
        await asyncio.sleep(0.9)  # Past the beep.
        self.assertGreater(strength(bytes(heard[-int(RATE * 0.3) * 2 :]), 1200), 0.9)
        over.cancel()
        await line.close()

    async def test_declines_when_the_service_is_down(self):
        from pytgcalls.exceptions import CallDeclined
        with self.assertRaises(CallDeclined):
            await self.call(voice=lambda: ServiceVoice("ws://127.0.0.1:9/"))


for name in [name for name in dir(CallCase) if name.startswith("test_")]:
    setattr(VoiceCallTest, name, None)  # Only its helpers are wanted here.
del CallCase

if __name__ == "__main__":
    unittest.main()
