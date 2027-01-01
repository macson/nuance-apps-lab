"""The line: answers an allowed caller, plays them a clip, records them, hangs up.

Audio goes both ways as raw frames, not files, because a voice model will take
the clip's place: `_play` is where its speech goes out and `_on_frames` is
where the caller's speech comes in.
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

from audio import FRAME_SECONDS, RATE, frames, open_recording

log = logging.getLogger("line")
MONO = AudioParameters(RATE, 1)


class Call:
    """One call in progress."""

    def __init__(self, caller, path):
        self.caller = caller
        self.path = path
        self.recording = None
        self.heard_bytes = 0
        self.ended = asyncio.Event()


class Line:
    """Answers one call at a time.

    `allowed` is the set of user ids that may call; anyone else is declined.
    A call ends when the caller hangs up, after `max_seconds`, or when the
    library gives up on a lost connection, which takes it about 20 seconds.
    """

    def __init__(self, calls, *, allowed, clip, recordings, max_seconds=60):
        self.calls = calls
        self.allowed = frozenset(allowed)
        self.clip = clip
        self.recordings = Path(recordings)
        self.max_seconds = max_seconds
        self.current = None
        self._tasks = set()
        calls.add_handler(self._on_ring, filters.chat_update(ChatUpdate.Status.INCOMING_CALL))
        calls.add_handler(self._on_left, filters.chat_update(ChatUpdate.Status.LEFT_CALL))
        calls.add_handler(self._on_frames, filters.stream_frame(Direction.INCOMING, Device.MICROPHONE))

    async def _on_ring(self, _calls, update):
        # Returns at once: the library delivers the rest of the call's
        # updates through this same path.
        caller = update.chat_id
        if caller not in self.allowed:
            log.info("declined %s: not in ALLOWED_CALLERS", caller)
            work = self._hang_up(caller)
        elif self.current:
            log.info("declined %s: already on a call", caller)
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

    async def _answer(self, call):
        player = None
        try:
            log.info("answering %s", call.caller)
            self.recordings.mkdir(parents=True, exist_ok=True)
            call.recording = open_recording(call.path)
            if not await self._connect(call):
                log.info("%s hung up before the call connected", call.caller)
                return
            log.info("connected to %s", call.caller)
            started = time.monotonic()
            player = asyncio.create_task(self._play(call))
            while not call.ended.is_set():
                if time.monotonic() - started > self.max_seconds:
                    log.info("hanging up: the call reached %s seconds", self.max_seconds)
                    break
                if call.caller not in await self.calls.calls:
                    log.warning("the connection to %s was lost", call.caller)
                    break
                await asyncio.sleep(0.1)
        except Exception:
            log.exception("the call with %s failed", call.caller)
        finally:
            if player:
                player.cancel()
                await asyncio.gather(player, return_exceptions=True)
            await self._hang_up(call.caller)  # Does nothing if they already left.
            if call.recording:
                call.recording.close()
            self.current = None
            log.info("call over: %.1f s from the caller in %s", call.heard_bytes / (RATE * 2), call.path)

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

    async def _play(self, call):
        """Send the clip at the speed it is heard: one frame every 10 ms by the clock."""
        try:
            due = time.monotonic()
            for frame in frames(self.clip):
                await self.calls.send_frame(call.caller, Device.MICROPHONE, frame)
                due += FRAME_SECONDS
                await asyncio.sleep(max(0, due - time.monotonic()))
            log.info("clip played")
        except NotInCallError:
            pass  # They hung up during the clip.
        except Exception:
            log.exception("the clip stopped early")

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
            self.current.ended.set()
        await asyncio.gather(*self._tasks, return_exceptions=True)
