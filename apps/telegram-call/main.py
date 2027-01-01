"""Signs in to the Telegram account and answers its calls until Ctrl+C."""
import asyncio
import logging
import os
import signal
from pathlib import Path

from pytgcalls import PyTgCalls
from telethon import TelegramClient

from audio import chime, load_clip, silence
from line import Line

HERE = Path(__file__).resolve().parent


def need(name):
    value = os.environ.get(name, "").strip()
    if not value:
        raise SystemExit(f"{name} is not set. Copy .env.example to .env and fill it in.")
    return value


async def user_ids(client, names):
    ids = set()
    for name in filter(None, (one.strip() for one in names.split(","))):
        ids.add(int(name) if name.isdigit() else await client.get_peer_id(name))
    return ids


async def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s: %(message)s")
    logging.getLogger("telethon").setLevel(logging.WARNING)
    api_id, api_hash, callers = int(need("TELEGRAM_API_ID")), need("TELEGRAM_API_HASH"), need("ALLOWED_CALLERS")
    clip_path = os.environ.get("CLIP", "").strip()
    clip = load_clip(clip_path) if clip_path else chime()

    # The session file is a full login to the account: only its owner may read it.
    os.umask(0o077)
    client = TelegramClient(str(HERE / "mira"), api_id, api_hash)
    await client.start()  # Asks for the number and the code the first time.
    calls = PyTgCalls(client)
    line = Line(
        calls,
        allowed=await user_ids(client, callers),
        clip=silence(0.5) + clip,
        recordings=HERE / "recordings",
        max_seconds=int(os.environ.get("MAX_CALL_SECONDS") or 60),
    )
    await calls.start()
    me = await client.get_me()
    print(f"Ready. Call {'@' + me.username if me.username else me.first_name} on Telegram. Ctrl+C stops.")

    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    await stop.wait()
    await line.close()
    await client.disconnect()


if __name__ == "__main__":
    asyncio.run(main())
