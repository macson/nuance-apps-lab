"""A voice that lives in another program, reached over a WebSocket.

This is the one file that knows the service's messages. The real service has
not been seen yet, so these are our own, and `stand_in.py` speaks them too:

to the service
  binary                     the caller, 16-bit mono PCM at 16 kHz, all the time
  {"type": "speech.start"}   the caller began to speak
  {"type": "speech.end"}     the caller stopped
  {"type": "interrupt"}      they spoke over the reply: drop the rest of it

from the service
  {"type": "reply.start"}    a reply begins
  binary                     its sound, 16-bit mono PCM at 24 kHz, as fast as it is made
  {"type": "reply.end"}      that was all of it
"""
import asyncio
import json
import logging

import aiohttp

from audio import FRAME_SECONDS, RATE, Resampler, frames
from voice import Meter, SpeechDetector, Voice

log = logging.getLogger("voice")
TO_SERVICE_RATE = 16_000
FROM_SERVICE_RATE = 24_000


LOCAL = "ws+unix:"


def local_url(path, page="/"):
    """The address of a service behind a socket file, for a machine whose firewall closes its own ports."""
    return f"{LOCAL}{path}:{page}"


class ServiceVoice(Voice):
    """`greeting` is played as the call connects, before the service says anything."""

    def __init__(self, url, greeting=b""):
        self.url = url
        self.greeting = greeting
        self.http = None
        self.socket = None

    async def open(self):
        url, connector = self.url, None
        if url.startswith(LOCAL):
            path, _, page = url.removeprefix(LOCAL).rpartition(":")
            url, connector = "ws://localhost" + page, aiohttp.UnixConnector(path)
        self.http = aiohttp.ClientSession(connector=connector)
        self.socket = await self.http.ws_connect(url, heartbeat=10, timeout=aiohttp.ClientWSTimeout(ws_close=2))

    async def close(self):
        if self.socket:
            await self.socket.close()
        if self.http:
            await self.http.close()

    async def run(self, ear, mouth):
        # `playing` is whether the sound arriving now should be heard. After an
        # interruption, what was already on its way is dropped until the next reply.
        self.playing = False
        self.replying = False
        self.detect = SpeechDetector()
        self.greeting_on = bool(self.greeting)
        mouth.say(self.greeting)
        listening = asyncio.create_task(self._listen(ear, mouth))
        speaking = asyncio.create_task(self._speak(mouth))
        try:
            done, _ = await asyncio.wait({listening, speaking}, return_when=asyncio.FIRST_COMPLETED)
            for one in done:
                one.result()
            log.warning("the voice service closed the connection (code %s)", self.socket.close_code)
        finally:
            listening.cancel()
            speaking.cancel()
            await asyncio.gather(listening, speaking, return_exceptions=True)

    async def _listen(self, ear, mouth):
        resample = Resampler(RATE, TO_SERVICE_RATE)
        async for frame in ear:
            self.greeting_on = self.greeting_on and mouth.talking
            # The greeting is always played out: it tells them the call works.
            talking = (mouth.talking or self.replying) and not self.greeting_on
            change = self.detect(frame, mira_talking=talking)
            if change == "start" and talking:
                self.playing = self.replying = False
                log.info("the caller spoke over it: stopped, with %.1f s unsaid", mouth.hush())
                await self.socket.send_json({"type": "interrupt"})
            if change:
                log.info("the caller %s speaking", "started" if change == "start" else "stopped")
                await self.socket.send_json({"type": f"speech.{change}"})
            await self.socket.send_bytes(resample(frame))

    async def _speak(self, mouth):
        resample, reply = Resampler(FROM_SERVICE_RATE, RATE), Meter()
        async for message in self.socket:
            if message.type == aiohttp.WSMsgType.BINARY:
                if self.playing:
                    sound = resample(message.data)
                    mouth.say(sound)
                    for frame in frames(sound):
                        reply(frame)
            elif message.type == aiohttp.WSMsgType.TEXT:
                kind = json.loads(message.data).get("type")
                if kind == "reply.start" and self.detect.speaking:
                    # They went on speaking before this reply began.
                    await self.socket.send_json({"type": "interrupt"})
                elif kind == "reply.start":
                    self.playing = self.replying = True
                    log.info("replying")
                    resample, reply = Resampler(FROM_SERVICE_RATE, RATE), Meter()
                elif kind == "reply.end":
                    if self.playing:
                        log.info("the reply is %.1f s long, loudest %.0f dB", reply.frames * FRAME_SECONDS, reply.loudest)
                    self.replying = False
