"""The line: answers an allowed caller, puts a voice on the call, records them, hangs up.

It knows Telegram and nothing of what is said: the talking is a `Voice`
(`voice.py`), given the caller's sound and a mouth to speak through.
"""
import asyncio
import logging
import time
from datetime import datetime, timezone
from pathlib import Path

from pytgcalls import filters
from pytgcalls.exceptions import NotInCallError
from pytgcalls.types import (
    CallConfig,
    ChatUpdate,
    Device,
    Direction,
    ExternalMedia,
    MediaStream,
    RecordStream,
)
from pytgcalls.types.raw import AudioParameters

from audio import RATE, open_recording
from voice import Ear, Mouth

log = logging.getLogger("line")
MONO = AudioParameters(RATE, 1)


class Call:
    """One call in progress."""

    def __init__(self, caller, path):
        self.caller = caller
        self.path = path
        self.recording = None
        self.began = time.monotonic()
        self.heard_bytes = 0
        self.ear = Ear()
        self.ended = asyncio.Event()
        self.why = "the caller hung up"


class Line:
    """Answers one call at a time.

    `allowed` is the set of user ids that may call; anyone else is declined.
    `voice` makes a new `Voice` for each call.
    A call ends when the caller hangs up, after `max_seconds`, when the voice
    stops, or when the library gives up on a lost connection, which takes it
    about 20 seconds.
    """

    def __init__(self, calls, *, allowed, voice, recordings, max_seconds=600):
        self.calls = calls
        self.allowed = frozenset(allowed)
        self.make_voice = voice
        self.recordings = Path(recordings)
        self.max_seconds = max_seconds
        self.current = None
        self.rings = 0
        self._tasks = set()
        calls.add_handler(self._on_ring, filters.chat_update(ChatUpdate.Status.INCOMING_CALL))
        calls.add_handler(self._on_left, filters.chat_update(ChatUpdate.Status.LEFT_CALL))
        calls.add_handler(self._on_frames, filters.stream_frame(Direction.INCOMING, Device.MICROPHONE))

    async def _on_ring(self, _calls, update):
        # Returns at once: the library delivers the rest of the call's
        # updates through this same path.
        caller = update.chat_id
        self.rings += 1
        if caller not in self.allowed:
            log.warning("CALL DECLINED: user %s is not in ALLOWED_CALLERS", caller)
            work = self._hang_up(caller)
        elif self.current:
            log.warning("CALL DECLINED: already on a call")
            work = self._hang_up(caller)
        else:
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            self.current = Call(caller, self.recordings / f"{stamp}-{caller}.wav")
            work = self._answer(self.current)
        task = asyncio.create_task(work)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _on_left(self, _calls, update):
        if self.current and self.current.caller == update.chat_id:
            self.current.ended.set()

    async def _on_frames(self, _calls, update):
        call = self.current
        if not call or call.caller != update.chat_id or call.recording is None:
            return
        for frame in update.frames:
            call.recording.writeframes(frame.frame)
            call.heard_bytes += len(frame.frame)
            call.ear.hear(frame.frame)

    async def _answer(self, call):
        voice, talking = self.make_voice(), []
        try:
            try:
                await voice.open()
            except Exception as error:
                call.why = f"declined, because the voice is not ready ({error})"
                return
            log.info("answering a call")
            self.recordings.mkdir(parents=True, exist_ok=True)
            call.recording = open_recording(call.path)
            if not await self._connect(call):
                call.why = "the caller gave up before it connected"
                return
            log.info("connected")
            started = time.monotonic()
            mouth = Mouth(lambda frame: self.calls.send_frame(call.caller, Device.MICROPHONE, frame))
            talking = [asyncio.create_task(mouth.run()), asyncio.create_task(voice.run(call.ear, mouth))]
            report = started + 10
            while not call.ended.is_set():
                if time.monotonic() > report:
                    report += 10
                    log.info("last 10 s: sent %s; heard %s", mouth.meter.read(), call.ear.meter.read())
                if time.monotonic() - started > self.max_seconds:
                    call.why = f"it reached the limit of {self.max_seconds} seconds (MAX_CALL_SECONDS)"
                    break
                if call.caller not in await self.calls.calls:
                    call.why = "the connection was lost"
                    break
                if any(task.done() for task in talking):
                    call.why = "the voice stopped"
                    break
                await asyncio.sleep(0.1)
        except Exception as error:
            call.why = f"it could not connect ({type(error).__name__})"
            log.exception("the call failed")
        finally:
            await self._hang_up(call.caller)  # Does nothing if they already left.
            for task in talking:
                task.cancel()
            for result in await asyncio.gather(*talking, return_exceptions=True):
                if isinstance(result, Exception) and not isinstance(result, NotInCallError):
                    call.why = f"the voice stopped ({type(result).__name__}: {result})"
                    log.error("the voice stopped", exc_info=result)
            await asyncio.gather(voice.close(), return_exceptions=True)
            if call.recording:
                call.recording.close()
                log.info("recorded %.1f s from the caller in %s", call.heard_bytes / (RATE * 2), call.path.name)
            log.info("CALL ENDED after %.0f s: %s", time.monotonic() - call.began, call.why)
            self.current = None

    async def _connect(self, call):
        """Accept the call. False if it ended first, which the library alone would wait out."""

        async def accept():
            await self.calls.play(
                call.caller, MediaStream(ExternalMedia.AUDIO, audio_parameters=MONO), CallConfig(timeout=20)
            )
            await self.calls.record(call.caller, RecordStream(audio=True, audio_parameters=MONO))

        accepting, ended = asyncio.create_task(accept()), asyncio.create_task(call.ended.wait())
        await asyncio.wait({accepting, ended}, return_when=asyncio.FIRST_COMPLETED)
        ended.cancel()
        if call.ended.is_set():
            accepting.cancel()
            await asyncio.gather(accepting, return_exceptions=True)
            return False
        await accepting
        return True

    async def _hang_up(self, caller):
        try:
            await self.calls.leave_call(caller)
        except NotInCallError:
            pass
        except Exception:
            log.exception("could not hang up on %s", caller)

    async def close(self):
        """End the current call, if any, and finish its recording."""
        if self.current:
            self.current.why = "this program was stopped"
            self.current.ended.set()
        await asyncio.gather(*self._tasks, return_exceptions=True)
