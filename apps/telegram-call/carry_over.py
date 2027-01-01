"""Finds the sign-in of an earlier copy of this program, so a new copy needn't ask for it all again."""
import logging
import shutil
from pathlib import Path

log = logging.getLogger("carry_over")
SESSION = "mira.session"


def earlier_copies(here, downloads):
    """Folders beside this one, or in Downloads, that hold this program and a sign-in, newest first."""
    found = {}
    for base in (here.parent, here.parent.parent, downloads):
        for pattern in ("telegram-call*", "telegram-call*/telegram-call*", "mira-v*", "mira-v*/mira-v*"):
            for folder in base.glob(pattern):
                session = folder / SESSION
                if folder.resolve() != here.resolve() and (folder / "line.py").is_file() and session.is_file():
                    found[folder.resolve()] = session.stat().st_mtime
    return sorted(found, key=found.get, reverse=True)


def offer(here, downloads=None):
    """Before the first sign-in here, offer to copy the last one. The earlier copy is left as it is."""
    if (here / SESSION).exists():
        return
    try:
        copies = earlier_copies(here, downloads or Path.home() / "Downloads")
    except OSError:
        return
    if not copies:
        return
    print(f"\nFound the sign-in from an earlier copy:\n  {copies[0]}\nIf that copy is still open in another window, close it now.")
    if input("Press Enter to use it, or type N to sign in from the beginning: ").strip().lower().startswith("n"):
        return
    for name in (".env", SESSION):
        if (copies[0] / name).is_file() and not (here / name).exists():
            shutil.copy2(copies[0] / name, here / name)
    log.info("carried over an earlier sign-in")
    print("Done. You can delete the earlier copy once this one works.")
