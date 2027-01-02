"""Signs in to the Telegram account and answers its calls until Ctrl+C."""
import asyncio
import logging
import os
import re
from pathlib import Path

from pytgcalls import PyTgCalls
from telethon import events
from telethon.tl import types

import carry_over
import stand_in
from accounts import keep_phones_quiet, set_up
from audio import chime, load_clip, silence
from line import Line
from voice import ClipVoice, SoundTest
from voice_service import LOCAL, ServiceVoice

log = logging.getLogger("main")
HERE = Path(__file__).resolve().parent
SETTINGS = HERE / ".env"
QUESTIONS = {
    "TELEGRAM_API_ID": ("API id, a number from https://my.telegram.org: ", r"\d+"),
    "TELEGRAM_API_HASH": ("API hash, 32 letters and numbers from the same page: ", r"[0-9a-fA-F]{32}"),
}


def read_env(path):
    """The NAME=value lines of a .env file."""
    found = {}
    for text in path.read_text(encoding="utf-8-sig", errors="replace").splitlines():
        name, equals, value = text.strip().removeprefix("export ").partition("=")
        if equals and not name.startswith("#"):
            value = value.strip()
            quoted = re.match(r"""(["'])(.*?)\1""", value)
            found[name.strip()] = quoted[2] if quoted else re.split(r"\s+#", value)[0].strip()
    return found


def borrow_keys(path):
    """The API id and hash from another project's .env, and nothing else in it.

    Returns what it found and what it could not. Never prints a value.
    """
    try:
        theirs = read_env(Path(path.strip().strip("\"'")).expanduser())
    except OSError as error:
        return {}, f"Could not open that file ({error.strerror})."
    keys, missing = {}, []
    for name, ending, valid in (
        ("TELEGRAM_API_ID", r"(api|app)_?id", r"\d+"),
        ("TELEGRAM_API_HASH", r"(api|app)_?hash", r"[0-9a-fA-F]{32}"),
    ):
        values = {
            value
            for theirs_name, value in theirs.items()
            if re.search(rf"(^|_){ending}$", theirs_name, re.IGNORECASE) and re.fullmatch(valid, value)
        }
        if len(values) == 1:
            keys[name] = values.pop()
        else:
            missing.append(f"{'more than one' if values else 'no'} {name.removeprefix('TELEGRAM_')}")
    if missing:
        return {}, f"That file has {' and '.join(missing)}, so none of it was used."
    return keys, None


class Settings(dict):
    """The environment, then .env. What is asked for in the window is kept in .env."""

    def __init__(self):
        super().__init__(read_env(SETTINGS) if SETTINGS.exists() else {})
        self.update({name: value for name, value in os.environ.items() if value.strip()})

    def _write(self, name, line):
        """Put `line` where `name` was, so the file never says two things."""
        old = SETTINGS.read_text(encoding="utf-8-sig", errors="replace").splitlines() if SETTINGS.exists() else []
        kept = [text for text in old if text.strip().removeprefix("export ").partition("=")[0].strip() != name]
        SETTINGS.write_text("\n".join(kept + line) + "\n", encoding="utf-8")

    def keep(self, name, value):
        self[name] = value
        self._write(name, [f"{name}={value}"])

    def forget(self, *names):
        for name in names:
            self.pop(name, None)
            self._write(name, [])

    def complete(self):
        """Ask for the keys that are missing, until they look right."""
        while not all(re.fullmatch(valid, self.get(name, "")) for name, (_, valid) in QUESTIONS.items()):
            path = input("Path of a .env file that has your Telegram API id and hash (or press Enter to type them): ")
            if not path.strip():
                break
            keys, problem = borrow_keys(path)
            for name, value in keys.items():
                self.keep(name, value)
            print(problem or "Found the API id and hash. Nothing else in that file was used.")
        for name, (question, valid) in QUESTIONS.items():
            while not re.fullmatch(valid, self.get(name, "")):
                typed = input(question).strip()
                if re.fullmatch(valid, typed):
                    self.keep(name, typed)
                elif typed:
                    print("That doesn't look right. Copy it from the page and try again.")


async def pick_voice(config):
    """What answers, from VOICE: `test` (the default), `parrot`, `clip`, or a voice service's ws:// address."""
    choice = config.get("VOICE") or "test"
    if choice == "test":
        return SoundTest
    clip_path = config.get("CLIP")
    clip = silence(0.5) + (load_clip(clip_path) if clip_path else chime())
    if choice == "clip":
        return lambda: ClipVoice(clip)
    if choice == "parrot":
        choice, _stop = await stand_in.start()
    elif not choice.startswith(("ws://", "wss://", LOCAL)):
        raise SystemExit("VOICE must be test, parrot, clip, or an address that starts with ws:// or wss://.")
    else:
        try:
            from own_voice import OwnVoice  # Private, so it is there only if someone put it there.
        except ModuleNotFoundError as missing:
            if missing.name != "own_voice":
                raise
        else:
            return lambda: OwnVoice(choice, greeting=clip)
    return lambda: ServiceVoice(choice, greeting=clip)


async def check(voice):
    """Try the voice once at the start: if it can't be reached, every call would be declined."""
    one = voice()
    try:
        await one.open()
        log.info("the voice is ready")
    except Exception as error:
        log.error("THE VOICE IS NOT READY, so calls will be declined: %s", error)
    finally:
        await one.close()


async def watch(line, account, seconds=45):
    """Says what to check when no call arrives."""
    await asyncio.sleep(seconds)
    if not line.rings:
        log.info("still waiting: no call has reached this account yet")
        print(
            f"No call yet. Check that you are calling {account}, from the account that may call,\n"
            "with a voice call, and that its Privacy and Security > Calls setting lets you call it."
        )


async def main(private=None):
    """`private` collects words that must stay out of a log."""
    private = set() if private is None else private
    # .env and the session file are a login to the account: only their owner may read them.
    os.umask(0o077)
    carry_over.offer(HERE)
    settings = Settings()
    settings.complete()
    voice = await pick_voice(settings)
    await check(voice)
    client, me, callers = await set_up(HERE / "mira", settings, private)

    try:
        if settings.get("QUIET_PHONES"):
            await keep_phones_quiet(client)
        await answer_calls(client, me, callers, voice, settings)
    finally:
        await client.disconnect()


async def answer_calls(client, me, callers, voice, settings):
    @client.on(events.Raw(types.UpdatePhoneCall))
    async def note(update):
        call = getattr(update, "phone_call", None)
        if isinstance(call, types.PhoneCallDiscarded):
            reason = type(call.reason).__name__.removeprefix("PhoneCallDiscardReason")
            log.info("Telegram says the call is over: %s, %s s", reason, call.duration)

    calls = PyTgCalls(client)
    line = Line(
        calls,
        allowed={user.id for user in callers},
        voice=voice,
        recordings=HERE / "recordings",
        max_seconds=int(settings.get("MAX_CALL_SECONDS") or 600),
    )
    await calls.start()
    account = "@" + me.username if me.username else me.first_name
    log.info("ready")
    print(f"\nREADY. Leave this window open and call {account} on Telegram now. Ctrl+C stops.\n")
    watching = asyncio.create_task(watch(line, account))

    try:
        await asyncio.Event().wait()  # Until Ctrl+C.
    finally:
        watching.cancel()
        await line.close()
