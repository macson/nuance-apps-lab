"""The library's log must keep what explains a silence and lose what is private."""
import logging
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from library_log import Useful, clean  # noqa: E402

ROUTE = (
    "Channel[transport|0|__: New selected connection: Conn[18025ab0:transport:Net[eth0:192.0.2.x/24:Ethernet:id=1]"
    ":86vb260M:0:0:host:udp:192.0.2.x:35664->GDSwnZdF:1:2122260224:srflx:udp:198.51.100.7:54269|CRWS|-|0|0|9115038259926154752|-]"
)


class LibraryLogTest(unittest.TestCase):
    def keep(self, text, level=logging.INFO, useful=None):
        record = logging.LogRecord("webrtc", level, "", 0, text, None, None)
        return record.getMessage() if (useful or Useful()).filter(record) else None

    def test_takes_out_addresses(self):
        self.assertIn("[my host by udp, their srflx, CRWS]", self.keep("p2p_transport_channel.cc:1877 " + ROUTE))
        for address in ("192.0.2.4:5000", "192.0.2.x", "2001:db8::12:3", "[2001:db8:1:2:3:4:5:6]:443", "reflector-1-ab.reflector:599"):
            self.assertEqual(clean(f"to {address} now"), "to [address] now")

        self.assertEqual(clean("AudioSendStream::ConfigureStream: a"), "AudioSendStream::ConfigureStream: a")

    def test_keeps_only_what_helps(self):
        self.assertEqual(self.keep("pacing_controller.cc:119 PacedSender paused."), "pacing_controller.cc:119 PacedSender paused.")
        self.assertEqual(self.keep("bitrate_allocator.cc:499 Current BWE 35200"), "bitrate_allocator.cc:499 Current BWE 35k")
        self.assertIsNone(self.keep("port.cc:134 Port created"))
        self.assertIsNone(self.keep("p2p_call.cpp:438 Sending initial setup: {\"ufrag\":\"a\",\"pwd\":\"b\"}"))
        self.assertIsNone(self.keep("p2p_transport_channel.cc:493 Set ICE ufrag: a pwd: b"))

    def test_repeats_are_thinned(self):
        useful, text = Useful(), "goog_cc_network_control.cc:653 bwe 1"
        self.assertIsNotNone(self.keep(text, logging.DEBUG, useful))
        self.assertIsNone(self.keep(text, logging.DEBUG, useful))


if __name__ == "__main__":
    unittest.main()
