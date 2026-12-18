"""cloud/bambu_cloud.py: MQTT packet encoding and report-delta merging. No network."""
import json
import os
import socket
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "cloud"))
import bambu_cloud as bc  # noqa: E402


def test_packets_encode_lengths():
    c = bc.pkt_connect("id", "u_1", "tok")
    assert c[0] == 0x10 and c[1] == len(c) - 2
    assert c[2:8] == b"\x00\x04MQTT" and c[8] == 4 and c[9] == 0xC2
    s = bc.pkt_subscribe(1, "device/X/report")
    assert s[0] == 0x82 and s[1] == len(s) - 2 and s[-1] == 0
    assert bc._len(321) == bytes([0xC1, 0x02])


def test_publish_roundtrip():
    a, b = socket.socketpair()
    a.sendall(bc.pkt_publish("device/X/report", b'{"print": {"layer_num": 3}}'))
    typ, flags, body = bc.read_packet(b)
    topic, payload = bc.parse_publish(flags, body)
    assert typ == 3 and topic == "device/X/report" and json.loads(payload)["print"]["layer_num"] == 3


def test_merge_keeps_fields_and_merges_trays_by_id():
    st = {"layer_num": 7, "subtask_name": "plate",
          "ams": {"ams": [{"id": "0", "tray": [{"id": "0", "remain": 62}, {"id": "2", "remain": 70, "tray_color": "40A4ADFF"}]}]}}
    bc.merge(st, {"layer_num": 8, "ams": {"ams": [{"id": "0", "tray": [{"id": "2", "remain": 50}]}]}})
    t = st["ams"]["ams"][0]["tray"]
    assert st["layer_num"] == 8 and st["subtask_name"] == "plate"
    assert t[1]["remain"] == 50 and t[1]["tray_color"] == "40A4ADFF" and t[0]["remain"] == 62


def test_consume_pushall_trigger(tmp_path):
    trig = tmp_path / "want-pushall"
    assert bc.consume_pushall_trigger(100.0, 90.0, str(trig)) is False
    trig.write_text("100.0")
    assert bc.consume_pushall_trigger(100.0, 99.0, str(trig), min_gap=2.0) is False
    assert trig.exists()
    assert bc.consume_pushall_trigger(102.0, 99.0, str(trig), min_gap=2.0) is True
    assert not trig.exists()
