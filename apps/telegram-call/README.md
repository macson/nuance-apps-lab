# Telegram call

Answers a real Telegram voice call. Someone on the allow list rings the
account from Telegram's own call screen; it picks up, plays them a clip,
records what they say, and hangs up. This is the proof that a persona can be
reached this way, before a voice model takes the clip's place. It is not built
on the Nuance API, and it is Python, because the calling library is.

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
   python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
   .venv/bin/python main.py
   ```

   The first run asks for the API id and hash (or the path of another
   project's `.env` that has them; it takes those two values and nothing
   else), who may call, the account's number, and the code Telegram sends it. Type them only into that window.
   The answers are kept in `.env` and the login in `mira.session`. Both are
   private: anyone with the session file is signed in to the account.
4. When it prints `Ready`, call the account from your phone. You should hear a
   chime. Say something, then hang up.
5. Listen to the newest file in `recordings/`. Tell anyone who calls that they
   are being recorded.

## Environment

Read from `.env` or the environment. `.env.example` lists them.

| Variable | Required | What it is |
| --- | --- | --- |
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` | yes | From my.telegram.org. |
| `ALLOWED_CALLERS` | yes | Usernames or numeric user ids, comma-separated. Everyone else is declined. |
| `CLIP` | no | An audio file to play, in any format ffmpeg reads. Defaults to a chime. |
| `MAX_CALL_SECONDS` | no | The longest a call may last. Defaults to 60. |

## How it is built

- `line.py` runs the call: one at a time, allowed callers only. Audio goes in
  and out as raw frames, so a voice model can replace the clip in `_play` and
  listen in `_on_frames`.
- `audio.py` is the sound: 16-bit mono PCM at 48 kHz, in 10 ms frames.
- `main.py` signs in and waits.

It uses [py-tgcalls](https://github.com/pytgcalls/pytgcalls) (LGPL-3.0) for
the call and [Telethon](https://docs.telethon.dev) for the account.

## Checks

```bash
.venv/bin/python test/test_settings.py
.venv/bin/python test/test_line.py
```

The first checks the setup questions. The second places real encrypted calls
between two lines on one machine, with only Telegram's servers faked. It
takes about 30 seconds, most of it waiting for a dropped connection to be noticed. It can't show that Telegram accepts
the account or that a phone hears the clip; only a live call does.
