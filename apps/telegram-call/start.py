"""Starts `main.py`, says in plain words what went wrong, and keeps a log that is safe to send.

Everything in `log.txt` passes through `Safe`, which takes out the keys,
phone numbers, codes, ids and names.
"""
import asyncio
import logging
import os
import platform
import queue
import re
import signal
import sys
from logging.handlers import QueueHandler, QueueListener
from pathlib import Path

import library_log

VERSION = "11 (2 January 2027)"
NEEDS_A_PERSON = 2  # Exit code; start.sh tells the service not to try again after it.
LOG = Path(__file__).resolve().parent / "log.txt"


class Safe(logging.Formatter):
    """A log line without anything private in it."""

    private = set()  # Exact words to hide, such as the names in ALLOWED_CALLERS.

    def format(self, record):
        text = super().format(record)
        for word in sorted(self.private, key=len, reverse=True):
            text = re.sub(rf"(?<!\w){re.escape(word)}(?!\w)", "[name]", text, flags=re.IGNORECASE)
        text = re.sub(r"\b[0-9a-fA-F]{24,}\b", "[key]", text)
        text = re.sub(r"(?<![\w.])@\w+", "[name]", text)
        text = re.sub(r"\+?\d(?:[\s()-]?\d){4,}", "[number]", text)
        return f"{self.formatTime(record)} {text}"


def explain(error):
    """What to do about it, in plain words, or None when we can't tell."""
    kind, text = type(error).__name__, str(error)
    if isinstance(error, ImportError):
        if "DLL" in text:
            return (
                "Windows is missing a part the calling library needs. Install it from\n"
                "https://aka.ms/vs/17/release/vc_redist.x64.exe and start again."
            )
        return "Setup is incomplete. Delete the .venv folder next to start.bat and start again."
    if "ApiIdInvalid" in kind:
        return "Telegram says the API id and hash don't match. Delete the .env file in this folder, start again, and enter them again."
    if kind in ("PhoneNumberBannedError", "UserDeactivatedBanError", "UserDeactivatedError"):
        return "Telegram has banned or closed this account, so it can't be used."
    if "AuthKey" in kind or "SessionRevoked" in kind:
        return "Telegram signed this test out. Delete mira.session in this folder and start again to sign in."
    if "FloodWait" in kind:
        return f"Telegram asks you to wait {getattr(error, 'seconds', 0) // 60 + 1} minutes before trying to sign in again."
    if "PhoneNumber" in kind:
        return "Telegram didn't accept that phone number. Use the spare account's number with its country code, such as +65..."
    if "PhoneCode" in kind or "PasswordHash" in kind or "Too many" in text or "consecutive sign-in" in text:
        return "The login code or password was wrong too many times. Start again and ask for a new one."
    if kind == "OperationalError" and "locked" in text:
        return "The test is already running in another window. Close that one first."
    if isinstance(error, (ConnectionError, TimeoutError, OSError)):
        return "Could not reach Telegram. Check your internet connection, and turn off any VPN or firewall that blocks it."
    return None


def main():
    file = logging.FileHandler(LOG, encoding="utf-8")
    file.setFormatter(Safe("%(levelname)s %(name)s: %(message)s"))
    screen = logging.StreamHandler()
    screen.setFormatter(logging.Formatter("%(asctime)s %(message)s", "%H:%M:%S"))
    # Clicking in a Windows console stops whoever prints to it. That must not be the call.
    lines = queue.SimpleQueue()
    to_screen = QueueHandler(lines)
    to_screen.addFilter(lambda record: record.name not in ("start", "webrtc", "ntgcalls"))
    QueueListener(lines, screen).start()
    logging.basicConfig(level=logging.INFO, handlers=[file, to_screen])
    library_log.listen()
    for noisy in ("telethon", "aiohttp", "asyncio"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
    log = logging.getLogger("start")
    print(f"Telegram call test, version {VERSION}")
    log.info("version %s", VERSION)
    log.info("Python %s on %s %s", platform.python_version(), platform.platform(), platform.machine())
    # A service is stopped this way. Leave as for Ctrl+C: hang up first, or the library never ends.
    signal.signal(signal.SIGTERM, lambda *_: signal.raise_signal(signal.SIGINT))
    while run(log):
        if os.environ.get("BACKGROUND"):
            return 1
        try:
            input("\nPress Enter to try again, or close this window: ")
        except (KeyboardInterrupt, EOFError):
            return 1
    return 0


def run(log):
    """One try. True if it stopped on a problem."""
    try:
        import main as app

        asyncio.run(app.main(private=Safe.private))
    except (KeyboardInterrupt, EOFError) as stop:
        if os.environ.get("BACKGROUND") and isinstance(stop, EOFError):
            log.error("stopped: a question needs an answer. Run ./start.sh by hand once.")
            sys.exit(NEEDS_A_PERSON)
        print("\nStopped.")
    except SystemExit as stop:
        log.error("stopped: %s", stop)
        print(f"\nPROBLEM: {stop}")
        return True
    except BaseException as error:
        log.exception("stopped by an error")
        print(f"\nPROBLEM: {explain(error) or f'something unexpected went wrong ({type(error).__name__}).'}")
        print("If that doesn't help, send the file log.txt from this folder. Keys, codes, names and phone numbers are left out of it.")
        return True
    return False


if __name__ == "__main__":
    sys.exit(main())
