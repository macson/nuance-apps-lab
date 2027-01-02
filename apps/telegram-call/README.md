# Telegram call

Answers a real Telegram voice call. Someone on the allow list rings the
account from Telegram's own call screen; it picks up, plays a chime, and hands
the call to a voice, with live sound both ways. It stops talking when the
caller speaks over it, and it records the caller. For now the voice is a
stand-in that says back what you said, until a real voice service is
connected. It is not built on the Nuance API, and it is Python, because the
calling library is.

Bots can't place or answer calls, so this signs in as a Telegram **user**
account through an unofficial client. Use an account made for it, never your
own: Telegram may limit or ban accounts it thinks are automated.

## Run it

You need Python 3.10 or later, a spare Telegram account with its own phone
number (not a VoIP one), and your usual Telegram account to call from.

1. Sign in to <https://my.telegram.org> with the spare account's number, open
   **API development tools**, and create an app to get an API id and hash.
2. In that account's Telegram settings, under **Privacy and Security > Calls**,
   allow calls from the people who will test it.
3. Start it. On Windows, install [Python](https://www.python.org/downloads/)
   and double-click `start.bat`. On Linux or a Mac:

   ```bash
   cd apps/telegram-call
   ./start.sh              # asks for what it needs, then answers calls
   ./start.sh background   # afterwards: keeps running as your own systemd service
   ```

   Sign in separately on each machine. Two machines can't share one
   `mira.session`: Telegram cancels a login it sees in two places.

   The first run asks for the API id and hash (or the path of another
   project's `.env` that has them; it takes those two values and nothing
   else), the account's number, the code Telegram sends it, and who may call.
   Anything typed wrong is asked for again. Each later start shows both
   accounts and lets you change either. Type them only into that window.
   The answers are kept in `.env` and the login in `mira.session`. Both are
   private: anyone with the session file is signed in to the account.
4. When it prints `Ready`, call the account from your usual one. You should
   hear a chime. Say a sentence and wait: it beeps, then says it back. Talk over
   it, and it stops.
5. Listen to the newest file in `recordings/`. Tell anyone who calls that they
   are being recorded.

## Environment

Read from `.env` or the environment. `.env.example` lists them.

| Variable | Required | What it is |
| --- | --- | --- |
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` | yes | From my.telegram.org. |
| `ALLOWED_CALLERS` | asked for | Usernames or numeric user ids, comma-separated. Everyone else is declined. |
| `VOICE` | no | What answers: `test` (the default for now) plays 30 s of unbroken sound, 5 s of silence, then a beep a second, to find where sound is lost. `parrot` says back what it heard, `clip` only plays the clip, a `ws://` address is a voice service. |
| `CLIP` | no | An audio file to play as the call connects, in any format ffmpeg reads. Defaults to a chime. |
| `QUIET_PHONES` | no | Set to 1 to stop the account's calls from also ringing on phones it is signed in on. |
| `MAX_CALL_SECONDS` | no | The longest a call may last. Defaults to 600. |

## How it is built

- `line.py` runs the call: one at a time, allowed callers only.
- `voice.py` is what a voice gets: an ear that gives the caller's sound in
  10 ms frames, and a mouth that lets sound out only as fast as it is heard,
  so it can stop at once. `SpeechDetector` tells when the caller speaks.
- `voice_service.py` is a voice in another program, over a WebSocket. It is the
  one file that knows that program's messages, so it is the one to change when
  the real service is connected.
- `stand_in.py` is a service with no model, for trying all of it.
- `audio.py` is the sound: 16-bit mono PCM at 48 kHz, and changing its rate.
- `accounts.py` signs in and settles who may call.
- `carry_over.py` offers the sign-in of an earlier copy to a new one.
- `main.py` puts it together and waits for calls. `start.py` starts it, explains errors in plain
  words, and keeps `log.txt`, which leaves out keys, codes, names and numbers.

It uses [py-tgcalls](https://github.com/pytgcalls/pytgcalls) (LGPL-3.0) for
the call and [Telethon](https://docs.telethon.dev) for the account.

## Checks

```bash
.venv/bin/python test/test_start.py
.venv/bin/python test/test_settings.py
.venv/bin/python test/test_accounts.py
.venv/bin/python test/test_carry_over.py
.venv/bin/python test/test_line.py
.venv/bin/python test/test_voice.py
.venv/bin/python test/test_library_log.py
```

The last two place real encrypted calls between two lines on one machine,
with only Telegram's servers faked. `test_line.py` takes about 30 seconds,
most of it waiting for a dropped connection to be noticed. They can't show
that Telegram accepts the account or how a phone call sounds; only a live call
does.
