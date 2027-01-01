"""Signs in to the Telegram account and answers its calls until Ctrl+C."""
import asyncio
import logging
import os
from pathlib import Path

from pytgcalls import PyTgCalls
from telethon import TelegramClient

from audio import chime, load_clip, silence
from line import Line

HERE = Path(__file__).resolve().parent
SETTINGS = HERE / ".env"
QUESTIONS = {
    "TELEGRAM_API_ID": "API id, from https://my.telegram.org: ",
    "TELEGRAM_API_HASH": "API hash, from the same page: ",
    "ALLOWED_CALLERS": "Who may call it? Your own Telegram @username: ",
}


def settings():
    """The environment, then .env; what is still missing is asked for and kept in .env."""
    found = {}
    if SETTINGS.exists():
        for text in SETTINGS.read_text(encoding="utf-8-sig").splitlines():
            name, equals, value = text.partition("=")
            if equals and not name.lstrip().startswith("#"):
                found[name.strip()] = value.strip().strip("\"'")
    found.update({name: value for name, value in os.environ.items() if value.strip()})
    for name, question in QUESTIONS.items():
        while not found.get(name) or (name == "TELEGRAM_API_ID" and not found[name].isdigit()):
            found[name] = input(question).strip()
            with SETTINGS.open("a", encoding="utf-8") as out:
                out.write(f"\n{name}={found[name]}\n")
    return found


async def user_ids(client, names):
    ids = set()
    for name in filter(None, (one.strip() for one in names.split(","))):
        try:
            ids.add(int(name) if name.isdigit() else await client.get_peer_id(name))
        except Exception as error:
            raise SystemExit(f"Telegram could not find {name} ({error}). Correct ALLOWED_CALLERS in {SETTINGS} and start again.")
    return ids


async def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s: %(message)s")
    logging.getLogger("telethon").setLevel(logging.WARNING)
    # .env and the session file are a login to the account: only their owner may read them.
    os.umask(0o077)
    config = settings()
    clip_path = config.get("CLIP")
    clip = load_clip(clip_path) if clip_path else chime()

    client = TelegramClient(str(HERE / "mira"), int(config["TELEGRAM_API_ID"]), config["TELEGRAM_API_HASH"])
    await client.start()  # Asks for the number and the code the first time.
    calls = PyTgCalls(client)
    line = Line(
        calls,
        allowed=await user_ids(client, config["ALLOWED_CALLERS"]),
        clip=silence(0.5) + clip,
        recordings=HERE / "recordings",
        max_seconds=int(config.get("MAX_CALL_SECONDS") or 60),
    )
    await calls.start()
    me = await client.get_me()
    print(f"Ready. Call {'@' + me.username if me.username else me.first_name} on Telegram. Ctrl+C stops.")

    try:
        await asyncio.Event().wait()  # Until Ctrl+C.
    finally:
        await line.close()
        await client.disconnect()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("Stopped.")
