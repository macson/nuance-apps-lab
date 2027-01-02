"""The log must be safe to send, and errors must say what to do."""
import logging
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from start import Safe, explain  # noqa: E402


class StartTest(unittest.TestCase):
    def test_the_log_leaves_out_what_is_private(self):
        Safe.private = {"boss_name", "m"}
        self.addCleanup(setattr, Safe, "private", set())
        private = ["+65 9123 4567", "6591234567", "12345", "0123456789abcdef" * 2, "@someone", "Boss_Name", "987654321"]
        text = Safe("%(message)s").format(logging.makeLogRecord({"msg": "a %s b " * len(private), "args": tuple(private)}))
        text = text.split(" ", 2)[2]  # After the date and time.
        for one in private:
            self.assertNotIn(one, text)
        kept = "the main connection timed out, CALL ENDED after 60 s: it reached the limit, TelegramServerError, line 120, 3.13.1, 4.5 s"
        self.assertTrue(Safe("%(message)s").format(logging.makeLogRecord({"msg": kept})).endswith(" " + kept))

    def test_explains_common_errors(self):
        from telethon.errors import ApiIdInvalidError, FloodWaitError, PhoneNumberInvalidError

        self.assertIn(".env", explain(ApiIdInvalidError(None)))
        self.assertIn("2 minutes", explain(FloodWaitError(None, 90)))
        self.assertIn("country code", explain(PhoneNumberInvalidError(None)))
        self.assertIn("vc_redist", explain(ImportError("DLL load failed while importing ntgcalls")))
        self.assertIn("internet", explain(ConnectionError("x")))
        self.assertIsNone(explain(KeyError("x")))


if __name__ == "__main__":
    unittest.main()
