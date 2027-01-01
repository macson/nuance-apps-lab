"""Signs in to the Telegram account and answers its calls until Ctrl+C."""
import asyncio
import getpass
import logging
import os
import re
from pathlib import Path

from pytgcalls import PyTgCalls
from telethon import TelegramClient, events
from telethon.tl import types

import stand_in
from audio import chime, load_clip, silence
from line import Line
from voice import ClipVoice
from voice_service import ServiceVoice

log = logging.getLogger("main")
HERE = Path(__file__).resolve().parent
SETTINGS = HERE / ".env"
QUESTIONS = {
    "TELEGRAM_API_ID": "API id, from https://my.telegram.org: ",
    "TELEGRAM_API_HASH": "API hash, from the same page: ",
    "ALLOWED_CALLERS": "Who may call it? Your own Telegram @username: ",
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


def settings():
    """The environment, then .env; what is still missing is asked for and kept in .env."""
    found = read_env(SETTINGS) if SETTINGS.exists() else {}
    found.update({name: value for name, value in os.environ.items() if value.strip()})

    def keep(name, value):
        found[name] = value
        with SETTINGS.open("a", encoding="utf-8") as out:
            out.write(f"\n{name}={value}\n")

    while not (found.get("TELEGRAM_API_ID") and found.get("TELEGRAM_API_HASH")):
        path = input("Path of a .env file that has your Telegram API id and hash (or press Enter to type them): ")
        if not path.strip():
            break
        keys, problem = borrow_keys(path)
        for name, value in keys.items():
            keep(name, value)
        print(problem or "Found the API id and hash. Nothing else in that file was used.")
    for name, question in QUESTIONS.items():
        while not found.get(name) or (name == "TELEGRAM_API_ID" and not found[name].isdigit()):
            keep(name, input(question).strip())
    return found


async def user_ids(client, names):
    ids = set()
    for name in filter(None, (one.strip() for one in names.split(","))):
        try:
            ids.add(int(name) if name.isdigit() else await client.get_peer_id(name))
        except Exception as error:
            raise SystemExit(f"Telegram could not find {name} ({error}). Correct ALLOWED_CALLERS in {SETTINGS} and start again.")
    return ids


async def pick_voice(config):
    """What answers, from VOICE: `parrot` (the default), `clip`, or a voice service's ws:// address."""
    clip_path = config.get("CLIP")
    clip = silence(0.5) + (load_clip(clip_path) if clip_path else chime())
    choice = config.get("VOICE") or "parrot"
    if choice == "clip":
        return lambda: ClipVoice(clip)
    if choice == "parrot":
        choice, _stop = await stand_in.start()
    elif not choice.startswith(("ws://", "wss://")):
        raise SystemExit("VOICE must be parrot, clip, or an address that starts with ws:// or wss://.")
    return lambda: ServiceVoice(choice, greeting=clip)


def ask(question, answer=input):
    """Ask again until something is typed."""
    while True:
        typed = answer(question).strip()
        if typed:
            return typed


async def watch(line, account, seconds=45):
    """Says what to check when no call arrives."""
    await asyncio.sleep(seconds)
    if not line.rings:
        log.info("still waiting: no call has reached this account yet")
        print(
            f"No call yet. Check that you are calling {account}, from the account you named,\n"
            "with a voice call, and that its Privacy and Security > Calls setting lets you call it."
        )


async def main(private=None):
    """`private` collects words that must stay out of a log."""
    private = set() if private is None else private
    # .env and the session file are a login to the account: only their owner may read them.
    os.umask(0o077)
    config = settings()
    private.update(name.strip().lstrip("@") for name in config["ALLOWED_CALLERS"].split(",") if name.strip().lstrip("@"))
    voice = await pick_voice(config)

    client = TelegramClient(str(HERE / "mira"), int(config["TELEGRAM_API_ID"]), config["TELEGRAM_API_HASH"])
    log.info("connecting to Telegram")
    await client.start(
        phone=lambda: ask("The SPARE account's phone number, with country code (such as +65...): "),
        code_callback=lambda: ask("The login code Telegram just sent to the spare account: "),
        password=lambda: ask("Its two-step password (nothing shows while you type): ", getpass.getpass),
    )
    me = await client.get_me()
    private.update(filter(None, (me.username, me.first_name, me.last_name)))
    log.info("signed in")
    allowed = await user_ids(client, config["ALLOWED_CALLERS"])
    if me.id in allowed:
        raise SystemExit(
            f"ALLOWED_CALLERS names the account this is signed in to. It must name the account you call FROM. Correct it in {SETTINGS} and start again."
        )

    @client.on(events.Raw(types.UpdatePhoneCall))
    async def note(update):
        call = update.phone_call
        if isinstance(call, types.PhoneCallDiscarded):
            reason = type(call.reason).__name__.removeprefix("PhoneCallDiscardReason")
            log.info("Telegram says the call is over: %s, %s s", reason, call.duration)

    calls = PyTgCalls(client)
    line = Line(
        calls,
        allowed=allowed,
        voice=voice,
        recordings=HERE / "recordings",
        max_seconds=int(config.get("MAX_CALL_SECONDS") or 600),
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
        await client.disconnect()


