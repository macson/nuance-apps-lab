"""Who Mira is and who may call her, asked for in the window and asked again when wrong.

Nothing here needs a file edited by hand: every answer is kept in `.env`, and
both accounts are shown at each start with a key to change either.
"""
import getpass
import logging
import re

from telethon import TelegramClient, errors
from telethon.tl import functions
from telethon.tl.types import User

log = logging.getLogger("accounts")


def ask(question, answer=input):
    """Ask again until something is typed."""
    while True:
        typed = answer(question).strip()
        if typed:
            return typed


def describe(user):
    name = " ".join(filter(None, (user.first_name, user.last_name))) or "no name"
    return f"{name} (@{user.username})" if user.username else name


def hide(private, user):
    """Keep this person's names out of the log."""
    private.update(filter(None, (user.username, user.first_name, user.last_name)))


async def sign_in(session, settings, private, make_client=TelegramClient):
    """The signed-in client and its account. Wrong keys or numbers are asked for again."""
    while True:
        client = make_client(str(session), int(settings["TELEGRAM_API_ID"]), settings["TELEGRAM_API_HASH"])
        log.info("connecting to Telegram")
        try:
            await client.start(
                phone=lambda: ask("The SPARE account's phone number, with country code (such as +65...): "),
                code_callback=lambda: ask("The login code Telegram just sent to the spare account: "),
                password=lambda: ask("Its two-step password (nothing shows while you type): ", getpass.getpass),
            )
        except errors.ApiIdInvalidError:
            log.warning("the API id and hash were refused")
            print("\nTelegram says that API id and hash don't belong together. Please enter them again.")
            await client.disconnect()
            settings.forget("TELEGRAM_API_ID", "TELEGRAM_API_HASH")
            settings.complete()
            continue
        except errors.PhoneNumberInvalidError:
            log.warning("the phone number was refused")
            print("\nTelegram doesn't know that number. Type it with its country code, such as +65...")
            await client.disconnect()
            continue
        except BaseException:
            await client.disconnect()
            raise
        me = await client.get_me()
        hide(private, me)
        log.info("signed in")
        return client, me


async def find(client, name):
    """The person meant by a @username, a t.me link or a numeric id, or None."""
    name = re.sub(r"^(https?://)?t\.me/", "", name.strip()).strip("/ ")
    try:
        found = await client.get_entity(int(name) if name.isdigit() else name)
    except (ValueError, TypeError, errors.RPCError) as error:
        log.warning("could not find that person (%s)", type(error).__name__)
        return None
    return found if isinstance(found, User) and not found.bot else None


async def choose_caller(client, me):
    """Ask who may call: pick from the people Mira has chats with, or type a @username."""
    while True:
        people = []
        async for chat in client.iter_dialogs(limit=50):
            user = chat.entity
            # 777000 is Telegram itself.
            if isinstance(user, User) and not (user.bot or user.deleted or user.id in (me.id, 777000)):
                people.append(user)
        people = people[:9]
        print("\nWho may call Mira? This is the account you will call FROM.")
        for number, user in enumerate(people, 1):
            print(f"  {number}. {describe(user)}")
        print("If you're not listed, send Mira's account any message from your own, then press Enter here.")
        typed = input("Type a number from the list, or a @username: ").strip()
        if not typed:
            continue
        if len(typed) == 1 and typed.isdigit():
            if 1 <= int(typed) <= len(people):
                return people[int(typed) - 1]
            print("\nThat number isn't in the list.")
            continue
        user = await find(client, typed)
        if user is None:
            print(f"\nTelegram has no person called {typed}. Check the spelling and try again.")
        elif user.id == me.id:
            print("\nThat is Mira's own account. Choose the other one, the account you will call from.")
        else:
            return user


async def keep_phones_quiet(client):
    """Stop this account's calls from also ringing on phones it is signed in on. It stays signed in there.

    The same switch is in Telegram under Settings > Devices, on each device.
    """
    try:
        found = await client(functions.account.GetAuthorizationsRequest())
        for device in found.authorizations:
            if device.current or device.call_requests_disabled or not re.search("ios|android", device.platform, re.I):
                continue
            await client(functions.account.ChangeAuthorizationSettingsRequest(device.hash, call_requests_disabled=True))
            log.info("calls to this account no longer ring on its %s device", device.platform)
    except errors.RPCError as error:
        log.warning("could not stop calls ringing on the account's phone (%s)", type(error).__name__)


async def set_up(session, settings, private, make_client=TelegramClient):
    """Sign in, settle who may call, and show both. Returns the client, its account and the callers."""
    client, me = await sign_in(session, settings, private, make_client)
    try:
        return await _settle(client, me, session, settings, private, make_client)
    except BaseException:
        await client.disconnect()  # Or the next try finds the session still in use.
        raise


async def _settle(client, me, session, settings, private, make_client):
    while True:
        callers = []
        for name in filter(None, (one.strip() for one in settings.get("ALLOWED_CALLERS", "").split(","))):
            private.add(name.lstrip("@"))
            user = await find(client, name)
            if user is None:
                print(f"\nTelegram could not find {name}, who was set to call Mira.")
            elif user.id == me.id:
                print(f"\n{name} was set to call Mira, but that is the account Mira is using.")
            else:
                callers.append(user)
        if not callers:
            print(f"\nMira is using {describe(me)}.")
            choice = input("Press Enter to choose who may call, or type M if Mira should use a different account: ")
            if choice.strip().lower() != "m":
                user = await choose_caller(client, me)
                callers = [user]
                settings.keep("ALLOWED_CALLERS", str(user.id))
        else:
            choice = ""
        for user in callers:
            hide(private, user)
        if callers:
            if settings.get("BACKGROUND"):
                return client, me, callers
            print(f"\n  Mira's account:  {describe(me)}\n  Who may call:    {', '.join(map(describe, callers))}\n")
            choice = input("Press Enter to start. Or type C to change who may call, M to change Mira's account: ")
        choice = choice.strip().lower()
        if choice == "m":
            log.info("changing Mira's account")
            print("\nSigning this program out of that account. Next, sign in to the one Mira should use.")
            await client.log_out()
            client, me = await sign_in(session, settings, private, make_client)
        elif choice == "c":
            log.info("changing who may call")
            settings.keep("ALLOWED_CALLERS", str((await choose_caller(client, me)).id))
        elif callers:
            return client, me, callers
