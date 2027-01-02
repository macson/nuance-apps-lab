"""A new copy can take the sign-in of the last one, and only when asked to."""
import contextlib
import io
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import carry_over  # noqa: E402


class CarryOverTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.downloads = Path(folder.name)
        # As Windows unpacks them: a folder named for the zip, with ours inside.
        self.old = self.copy("telegram-call/telegram-call", "old", 1)
        self.last = self.copy("telegram-call-v4/telegram-call", "last", 2)
        self.here = self.downloads / "mira-v5" / "mira-v5"
        self.here.mkdir(parents=True)

    def copy(self, path, text, age):
        folder = self.downloads / path
        folder.mkdir(parents=True)
        (folder / "line.py").touch()
        for name in (".env", carry_over.SESSION):
            (folder / name).write_text(text)
            os.utime(folder / name, (age, age))
        return folder

    def offer(self, *answers):
        with mock.patch("builtins.input", side_effect=answers) as asked, contextlib.redirect_stdout(io.StringIO()):
            carry_over.offer(self.here, self.downloads)
        self.assertEqual(asked.call_count, len(answers))
        return {one.name: one.read_text() for one in self.here.iterdir()}

    def test_takes_the_newest_and_leaves_it_in_place(self):
        self.assertEqual(self.offer(""), {".env": "last", carry_over.SESSION: "last"})
        self.assertTrue((self.last / carry_over.SESSION).exists())
        self.offer()  # Signed in now, so it doesn't ask again.

    def test_can_be_refused(self):
        self.assertEqual(self.offer("n"), {})

    def test_does_not_ask_when_there_is_none(self):
        for folder in (self.old, self.last):
            (folder / carry_over.SESSION).unlink()
        self.assertEqual(self.offer(), {})


if __name__ == "__main__":
    unittest.main()
