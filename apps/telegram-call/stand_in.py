"""A stand-in voice service, with no model: a beep, then whatever the caller said.

A phone can send a voice very quietly, so it is made as loud as a normal one
first. The beep is there so that a reply is heard even if the words are not.

It speaks the messages in `voice_service.py`, so a call can be tried end to
end, interruptions included, before the real service is connected.
"""
import asyncio
import json
import sys
import tempfile
from pathlib import Path

import numpy as np
from aiohttp import WSMsgType, web

from audio import RATE, Resampler, tone
from voice_service import FROM_SERVICE_RATE, TO_SERVICE_RATE, local_url

LEAD_IN = int(TO_SERVICE_RATE * 0.35) * 2  # Speech is noticed a little after it starts.
LONGEST = TO_SERVICE_RATE * 2 * 30
PIECE = int(FROM_SERVICE_RATE * 0.1) * 2


LOUDNESS = -18  # dB, for the louder parts of the voice
MOST_GAIN = 40  # dB
BEEP = Resampler(RATE, FROM_SERVICE_RATE)(tone(880, 0.15))


def louder(pcm):
    """The same sound, with its louder parts brought to `LOUDNESS`."""
    samples = np.frombuffer(pcm, "<i2").astype(np.float32)
    piece = TO_SERVICE_RATE // 50
    pieces = samples[: len(samples) // piece * piece].reshape(-1, piece)
    if not len(pieces) or not samples.any():
        return pcm
    loud = np.percentile(np.sqrt((pieces**2).mean(axis=1)), 90)
    gain = min(32768 * 10 ** (LOUDNESS / 20) / max(loud, 1e-3), 10 ** (MOST_GAIN / 20))
    return (32767 * np.tanh(samples * gain / 32767)).astype("<i2").tobytes()


async def talk(request):
    socket = web.WebSocketResponse()
    await socket.prepare(request)
    heard, speaking, reply = bytearray(), False, None

    async def say_back(pcm):
        await socket.send_json({"type": "reply.start"})
        sound = BEEP + bytes(PIECE) + Resampler(TO_SERVICE_RATE, FROM_SERVICE_RATE)(louder(pcm))
        for at in range(0, len(sound), PIECE):
            await socket.send_bytes(sound[at : at + PIECE])
            await asyncio.sleep(0.02)  # About five times faster than it is heard.
        await socket.send_json({"type": "reply.end"})

    async def stop():
        if reply:
            reply.cancel()
            await asyncio.gather(reply, return_exceptions=True)

    try:
        async for message in socket:
            if message.type == WSMsgType.BINARY:
                heard += message.data
                del heard[: -(LONGEST if speaking else LEAD_IN)]
            elif message.type == WSMsgType.TEXT:
                kind = json.loads(message.data).get("type")
                if kind == "speech.start":
                    speaking = True
                elif kind == "interrupt":
                    await stop()
                elif kind == "speech.end":
                    speaking = False
                    await stop()
                    reply = asyncio.create_task(say_back(bytes(heard)))
                    heard.clear()
    finally:
        await stop()
    return socket


_folders = []  # Kept, because a temporary folder deletes itself once nothing holds it.


async def start():
    """Serve this program only. Returns the service's address and how to stop it."""
    app = web.Application()
    app.router.add_get("/", talk)
    runner = web.AppRunner(app)
    await runner.setup()
    if sys.platform == "win32":
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        return f"ws://127.0.0.1:{site._server.sockets[0].getsockname()[1]}/", runner.cleanup
    # A file, not a port: a strict firewall can forbid a program to call its own machine.
    folder = tempfile.TemporaryDirectory(prefix="mira-")
    _folders.append(folder)
    path = Path(folder.name) / "voice"
    await web.UnixSite(runner, path).start()

    async def stop():
        await runner.cleanup()
        folder.cleanup()

    return local_url(path), stop
