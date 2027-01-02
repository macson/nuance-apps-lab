"""Setup must recover from every wrong answer without the program quitting."""
import contextlib
import io
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from telethon.errors import ApiIdInvalidError, PhoneNumberInvalidError  # noqa: E402
from telethon.tl.types import User  # noqa: E402

import accounts  # noqa: E402


def person(number, name, username=None):
    return User(id=number, first_name=name, username=username, bot=False, deleted=False)


MIRA, BOSS, OTHER = person(1, "Mira", "mira_acc"), person(2, "Boss", "boss"), person(3, "Lee")


class Settings(dict):
    def keep(self, name, value):
        self[name] = value

    def forget(self, *names):
        for name in names:
            del self[name]

    def complete(self):
        self.update(TELEGRAM_API_ID="1", TELEGRAM_API_HASH="right")


class Telegram:
    """Accounts on a fake Telegram. Each sign-in takes the next of `signs_in`: an account or an error."""

    def __init__(self, *signs_in):
        self.signs_in = list(signs_in)
        self.signed_out, self.open = [], 0

    def __call__(self, _session, _id, _hash):
        client = SimpleNamespace(me=None)

        async def start(**_):
            self.open += 1
            who = self.signs_in.pop(0)
            if isinstance(who, Exception):
                raise who
            client.me = who

        async def get_me():
            return client.me

        async def disconnect():
            self.open -= 1

        async def log_out():
            self.signed_out.append(client.me.id)
            self.open -= 1

        async def get_entity(name):
            for one in (MIRA, BOSS, OTHER):
                if name == one.id or str(name).lstrip("@") == one.username:
                    return one
            raise ValueError("No user has that name")

        async def iter_dialogs(limit):
            for one in (person(777000, "Telegram"), client.me, BOSS, OTHER):
                yield SimpleNamespace(entity=one)

        vars(client).update(
            start=start, get_me=get_me, disconnect=disconnect, log_out=log_out, get_entity=get_entity, iter_dialogs=iter_dialogs
        )
        return client


class SetUpTest(unittest.IsolatedAsyncioTestCase):
    async def set_up(self, telegram, caller, *answers, **more):
        self.settings = Settings(TELEGRAM_API_ID="1", TELEGRAM_API_HASH="x", **more)
        if caller:
            self.settings["ALLOWED_CALLERS"] = caller
        said, self.private = io.StringIO(), set()
        with mock.patch("builtins.input", side_effect=answers) as asked, contextlib.redirect_stdout(said):
            _client, me, callers = await accounts.set_up("session", self.settings, self.private, telegram)
        self.assertEqual(asked.call_count, len(answers))
        self.assertEqual(telegram.open, 1)
        return me.id, [one.id for one in callers], said.getvalue()

    async def test_shows_both_accounts_and_starts(self):
        me, callers, said = await self.set_up(Telegram(MIRA), "@boss", "")
        self.assertEqual((me, callers), (1, [2]))
        self.assertIn("Mira's account:  Mira (@mira_acc)", said)
        self.assertIn("Who may call:    Boss (@boss)", said)
        self.assertLessEqual({"mira_acc", "Mira", "boss", "Boss"}, self.private)

    async def test_in_the_background_it_asks_nothing(self):
        me, callers, _ = await self.set_up(Telegram(MIRA), "@boss", BACKGROUND="1")
        self.assertEqual((me, callers), (1, [2]))
        self.assertLessEqual({"mira_acc", "boss"}, self.private)

    async def test_a_wrong_name_is_asked_for_again(self):
        _, callers, said = await self.set_up(Telegram(MIRA), "@bos", "", "@nobody", "mira_acc", "https://t.me/boss", "")
        self.assertEqual(callers, [2])
        self.assertEqual(self.settings["ALLOWED_CALLERS"], "2")
        for part in ("could not find @bos,", "no person called @nobody", "That is Mira's own account"):
            self.assertIn(part, said)

    async def test_picks_from_the_list(self):
        _, callers, said = await self.set_up(Telegram(MIRA), None, "", "", "9", "2", "")
        self.assertEqual(callers, [3])
        self.assertNotIn("Telegram\n", said)

    async def test_mira_on_the_callers_account_can_sign_in_again(self):
        telegram = Telegram(BOSS, MIRA)
        me, callers, said = await self.set_up(telegram, "@boss", "m", "")
        self.assertEqual((me, callers, telegram.signed_out), (1, [2], [2]))
        self.assertIn("that is the account Mira is using", said)

    async def test_either_can_be_changed_at_the_start(self):
        telegram = Telegram(OTHER, MIRA)
        me, callers, _ = await self.set_up(telegram, "@boss", "M", "c", "2", "")
        self.assertEqual((me, callers), (1, [3]))

    async def test_wrong_keys_and_numbers_are_asked_for_again(self):
        telegram = Telegram(ApiIdInvalidError(None), PhoneNumberInvalidError(None), MIRA)
        self.assertEqual((await self.set_up(telegram, "@boss", ""))[0], 1)
        self.assertEqual(self.settings["TELEGRAM_API_HASH"], "right")


class QuietPhonesTest(unittest.IsolatedAsyncioTestCase):
    async def test_only_other_phones_stop_ringing(self):
        def device(number, platform, current=False, disabled=False):
            return SimpleNamespace(hash=number, platform=platform, current=current, call_requests_disabled=disabled)

        changed = []

        async def client(request):
            if type(request).__name__ == "GetAuthorizationsRequest":
                return SimpleNamespace(authorizations=[
                    device(0, "Linux", current=True), device(1, "iOS"), device(2, "Android", disabled=True), device(3, "Windows"),
                ])  # fmt: skip
            changed.append((request.hash, request.call_requests_disabled, request.encrypted_requests_disabled))

        await accounts.keep_phones_quiet(client)
        self.assertEqual(changed, [(1, True, None)])


if __name__ == "__main__":
    unittest.main()
