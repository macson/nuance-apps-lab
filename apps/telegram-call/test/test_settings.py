"""The questions of a first run, and taking the keys from another project's .env."""
import contextlib
import gc
import io
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import main  # noqa: E402

HASH = "0123456789abcdef" * 2


class SettingsTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.other = self.folder / "other project.env"
        for patch in (mock.patch.object(main, "SETTINGS", self.folder / ".env"), mock.patch.dict(os.environ, clear=True)):
            patch.start()
            self.addCleanup(patch.stop)

    def run_with(self, *answers):
        said = io.StringIO()
        with mock.patch("builtins.input", side_effect=answers), contextlib.redirect_stdout(said):
            settings = main.Settings()
            settings.complete()
            return settings, said.getvalue()

    def test_takes_only_the_keys(self):
        for names in (("API_ID", "API_HASH"), ("TELEGRAM_API_ID", "TELEGRAM_API_HASH"), ("tg_app_id", "tg_app_hash")):
            with self.subTest(names=names):
                main.SETTINGS.unlink(missing_ok=True)
                self.other.write_text(
                    f'# mine\nBOT_TOKEN=secret1\nSESSION_STRING=secret2\n{names[0]}=123 # id\nexport {names[1]}="{HASH}"\nCLIP=x\n'
                )
                found, said = self.run_with(f'"{self.other}"')
                self.assertEqual(found, {"TELEGRAM_API_ID": "123", "TELEGRAM_API_HASH": HASH})
                self.assertNotIn("secret", main.SETTINGS.read_text())
                self.assertNotIn(HASH, said)
                self.assertEqual(self.run_with()[0], found)  # The next run asks nothing.

    def test_says_what_it_could_not_find_then_lets_them_type(self):
        self.other.write_text("BOT_TOKEN=secret1\nAPI_ID=123\n")
        found, said = self.run_with(str(self.folder / "nowhere"), str(self.other), "", "abc", "456", "short", HASH)
        self.assertIn("Could not open that file", said)
        self.assertIn("no API_HASH", said)
        self.assertNotIn("secret", said)
        self.assertEqual(found["TELEGRAM_API_ID"], "456")

    def test_does_not_guess_between_two(self):
        self.other.write_text(f"A_API_ID=1\nB_API_ID=2\nAPI_HASH={HASH}\n")
        keys, problem = main.borrow_keys(str(self.other))
        self.assertEqual(keys, {})
        self.assertIn("more than one API_ID", problem)

    def test_a_changed_answer_replaces_the_old_one(self):
        main.SETTINGS.write_text("# mine\nALLOWED_CALLERS=@wrong\nVOICE=clip\nALLOWED_CALLERS=@wrong2\n")
        settings = main.Settings()
        settings.keep("ALLOWED_CALLERS", "5")
        self.assertEqual(main.SETTINGS.read_text(), "# mine\nVOICE=clip\nALLOWED_CALLERS=5\n")


class VoiceCheckTest(unittest.IsolatedAsyncioTestCase):
    async def test_the_stand_in_can_be_reached_call_after_call(self):
        voice = await main.pick_voice({"VOICE": "parrot"})
        gc.collect()
        for _ in range(2):
            with self.assertLogs("main", "INFO") as logged:
                await main.check(voice)
            self.assertIn("the voice is ready", logged.output[0])


if __name__ == "__main__":
    unittest.main()
