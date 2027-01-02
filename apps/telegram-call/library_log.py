"""The calling library's own account of a call, cut down to what says why sound stopped.

It is very talkative, and it names addresses and connection passwords. Only
messages from the files below are kept, and only after those are taken out.
"""
import logging
import re
import time

KEPT = {
    "audio_encoder_opus.cc", "audio_send_stream.cc", "bitrate_allocator.cc", "call.cc", "call_interface.cpp",
    "channel.cc", "dtls_transport.cc", "goog_cc_network_control.cc", "loss_based_bwe_v2.cc",
    "native_connection.cpp", "native_network_interface.cpp", "p2p_call.cpp", "pacing_controller.cc",
    "rtp_sender_audio.cc", "rtp_transport.cc", "srtp_transport.cc", "stream_manager.cpp",
    "webrtc_voice_engine.cc", "wrapping_active_ice_controller.cc",
}  # fmt: skip
ROUTES = re.compile(r"New selected connection|state changed from|No selected connection")
SECRET = re.compile(r"pwd|ufrag|fingerprint|candidate:|Cand\[", re.IGNORECASE)
CONNECTION = re.compile(
    r"Conn\[.*?:(host|srflx|prflx|relay):(\w+):[^>]*->.*?:(host|srflx|prflx|relay):\w+:.*?\|(.*?)\|[^\]]*\]"
)
ADDRESS = re.compile(
    r"\d{1,3}(?:\.(?:\d{1,3}|x)){3}(?::\d+)?"
    r"|(?<![\w:])\[?(?:[0-9a-fA-F]{0,4}:){2,}[0-9a-fA-Fx:.]*\]?(?::\d+)?(?!\w)"
    r"|[\w-]+\.(?:reflector|local)\b(?::\d+)?"
)
OFTEN = 5  # seconds between two debug messages from the same line of the library


def clean(text):
    """The message with no address in it, and with numbers short enough to stay out of `Safe`'s way."""
    text = CONNECTION.sub(r"[my \1 by \2, their \3, \4]", text)
    text = re.sub(r"Net\[.*?\]", "[network]", text)
    text = ADDRESS.sub("[address]", text)
    text = re.sub(r"\b\d{9,10}\b", lambda number: "#" + number[0][-3:], text)  # Which stream it is.
    text = re.sub(r"\b\d{5,8}\b", lambda number: f"{int(number[0]) / 1000:.0f}k", text)
    return text[:700]


class Useful(logging.Filter):
    def __init__(self):
        super().__init__()
        self._last = {}

    def filter(self, record):
        where, _, text = record.getMessage().partition(" ")
        file = where.partition(":")[0]
        serious = record.levelno >= logging.WARNING and file != "ntgcalls.cpp"
        route = file == "p2p_transport_channel.cc" and ROUTES.search(text)
        if not (file in KEPT or route or serious) or SECRET.search(text):
            return False
        if record.levelno == logging.DEBUG and "{" not in text:
            now = time.monotonic()
            if now - self._last.get(where, -OFTEN) < OFTEN:
                return False
            self._last[where] = now
        record.msg, record.args = f"{where} {clean(text)}", None
        return True


def listen():
    """Call before the library is loaded: it turns its log off unless a level is set."""
    for name in ("webrtc", "ntgcalls"):
        logger = logging.getLogger(name)
        logger.setLevel(logging.DEBUG)
        logger.addFilter(Useful())
