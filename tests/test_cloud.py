"""cloud/bambu_cloud.py: MQTT packet encoding and report-delta merging. No network."""
import io
import json
import os
import socket
import subprocess
import sys
import time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO not in sys.path:
    sys.path.insert(0, REPO)

from cloud import bambu_cloud as bc  # noqa: E402
from cloud import p1_camera  # noqa: E402
from cloud import status_store  # noqa: E402
from gui import cloud as gui_cloud  # noqa: E402
from gui import server as gui_server  # noqa: E402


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


def test_bambu_cloud_status_env_honored_consistently(tmp_path, monkeypatch):
    status_path = tmp_path / "custom-dir" / "cloud-status.json"
    monkeypatch.setenv("BAMBU_CLOUD_STATUS", str(status_path))

    assert status_store.status_file() == str(status_path)
    assert status_store.pushall_trigger_file() == str(tmp_path / "custom-dir" / "want-pushall")

    # bambu_cloud.write_status honors BAMBU_CLOUD_STATUS
    bc.write_status({
        "connected": True,
        "at": time.time(),
        "print": {"gcode_state": "RUNNING", "layer_num": 5, "total_layer_num": 20},
    })
    assert status_path.is_file()

    # gui.cloud.read & request_refresh honor BAMBU_CLOUD_STATUS
    rep = gui_cloud.read()
    assert rep is not None and rep["state"] == "RUNNING" and rep["layer_num"] == 5
    gui_cloud.request_refresh()
    trig = tmp_path / "custom-dir" / "want-pushall"
    assert trig.is_file()
    assert bc.consume_pushall_trigger(time.time() + 10.0, 0.0) is True
    assert not trig.exists()


def test_bambu_cloud_token_env_honored_by_p1_camera(tmp_path, monkeypatch):
    tok_path = tmp_path / "custom-token.json"
    tok_path.write_text(json.dumps({"access_token": "tok_test", "dev_id": "DEV123"}))
    monkeypatch.setenv("BAMBU_CLOUD_TOKEN", str(tok_path))
    monkeypatch.setattr(p1_camera, "_code", None)
    seen = []

    def fake_api(method, path, body=None, token=None, base=bc.API):
        seen.append((method, path, token))
        return 200, {"devices": [{"dev_id": "DEV123", "dev_access_code": "12345678"}]}, {}

    monkeypatch.setattr(p1_camera.bambu_cloud, "api", fake_api)
    assert p1_camera.access_code(refresh=True) == "12345678"
    assert seen == [("GET", "/v1/iot-service/api/user/bind", "tok_test")]


def test_gui_server_log_writes_to_stderr_only(monkeypatch):
    out_buf, err_buf = io.StringIO(), io.StringIO()
    monkeypatch.setattr(sys, "stdout", out_buf)
    monkeypatch.setattr(sys, "stderr", err_buf)
    gui_server.log("action", "light", "ok")
    assert out_buf.getvalue() == ""
    assert "action light ok" in err_buf.getvalue()


def test_agentctl_bad_workspace_args_return_json_exit_64():
    agentctl = os.path.join(REPO, "agentctl")
    bad_cases = [
        ["workspace", "point", "--pin", "not-a-coord"],
        ["workspace", "point", "--pin", "10"],
        ["workspace", "point", "--camera-pos", "1,2"],
        ["workspace", "point", "--camera-target", "a,b,c"],
        ["workspace", "palette", "--apply", "{bad json"],
    ]
    for argv in bad_cases:
        p = subprocess.run([sys.executable, agentctl] + argv, capture_output=True, text=True)
        assert p.returncode == 64, "argv=%r rc=%d stdout=%r stderr=%r" % (argv, p.returncode, p.stdout, p.stderr)
        assert "Traceback" not in p.stderr
        data = json.loads(p.stdout)
        assert data["ok"] is False and data["exit_code"] == 64
