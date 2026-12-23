"""Unit tests for bam-agent-mcp (MCP stdio server). No app or network required."""
import base64
import importlib.machinery
import importlib.util
import io
import json
import os
import stat
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
MCP_PATH = os.path.join(HERE, "..", "bam-agent-mcp")

_loader = importlib.machinery.SourceFileLoader("bam_agent_mcp", MCP_PATH)
_spec = importlib.util.spec_from_loader("bam_agent_mcp", _loader)
mcp = importlib.util.module_from_spec(_spec)
_loader.exec_module(mcp)


def test_initialize_ping_and_tools_list():
    r = mcp.handle_message({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                            "params": {"protocolVersion": "2025-03-26"}})
    assert r["result"]["protocolVersion"] == "2025-03-26"
    assert r["result"]["serverInfo"]["name"] == "bam-agent"

    # Notification produces no response
    assert mcp.handle_message({"jsonrpc": "2.0", "method": "notifications/initialized"}) is None

    # Ping
    assert mcp.handle_message({"jsonrpc": "2.0", "id": 2, "method": "ping"})["result"] == {}

    # Tools list
    tools = mcp.handle_message({"jsonrpc": "2.0", "id": 3, "method": "tools/list"})["result"]["tools"]
    names = {t["name"] for t in tools}
    assert {
        "printer_status", "printer_job", "printer_hms", "printer_dry_status",
        "printer_ams_get", "printer_camera", "printer_file_info", "printer_slice",
        "printer_lint", "printer_slice_diff", "printer_layer_view",
        "workspace_open", "workspace_see", "workspace_point", "workspace_palette",
        "makerworld_info", "makerworld_download", "makerworld_parts", "makerworld_remix",
        "printer_light", "printer_temp", "printer_speed", "printer_pause",
        "printer_resume", "printer_stop", "printer_load", "printer_unload",
        "printer_ams_set", "printer_print",
    } <= names
    for t in tools:
        assert t["inputSchema"]["type"] == "object" and "annotations" in t

    # Unknown method -> -32601
    err = mcp.handle_message({"jsonrpc": "2.0", "id": 4, "method": "nope/method"})
    assert err["error"]["code"] == -32601


def test_build_argv_and_validation():
    assert mcp.build_argv("printer_status", {}) == (["status"], None)
    assert mcp.build_argv("printer_ams_get", {"slot": "a2"}) == (["ams-get", "A2"], None)
    assert mcp.build_argv("printer_light", {"on": True, "dry_run": True}) == (["--dry-run", "light", "on"], None)
    assert mcp.build_argv("printer_temp", {"which": "bed", "target_c": 60}) == (["temp", "bed", "60"], None)
    assert mcp.build_argv("printer_temp", {"which": "bed", "target_c": 110}) == (["temp", "bed", "110"], None)
    assert mcp.build_argv("printer_temp", {"which": "nozzle", "target_c": 300}) == (["temp", "nozzle", "300"], None)
    assert mcp.build_argv("printer_speed", {"level": "sport"}) == (["speed", "sport"], None)
    assert mcp.build_argv("printer_pause", {}) == (["pause"], None)
    assert mcp.build_argv("printer_unload", {}) == (["unload"], None)
    assert mcp.build_argv("printer_unload", {"slot": "A1"}) == (["unload", "A1"], None)
    assert mcp.build_argv("printer_ams_set", {"slot": "A3", "colour": "00B1B7", "vendor": "Bambu", "preset": "PLA"}) == (
        ["ams-set", "A3", "--colour", "00B1B7", "--vendor", "Bambu", "--preset", "PLA"], None
    )
    assert mcp.build_argv("printer_file_info", {"file": "/tmp/a.3mf"}) == (
        ["info", os.path.abspath("/tmp/a.3mf")], None
    )
    assert mcp.build_argv("printer_slice", {"file": "/tmp/a.3mf", "plate": 2, "timelapse": True, "skip_objects": [3, 5]}) == (
        ["slice", os.path.abspath("/tmp/a.3mf"), "--plate", "2", "--timelapse", "--skip-objects", "3,5"], None
    )
    assert mcp.build_argv("printer_lint", {
        "file": "/tmp/a.gcode.3mf", "plate": 1, "expect_plate": "smooth",
        "keepouts": [[10, 20, 30, 40]], "baseline": "/tmp/base.json",
    }) == (
        ["lint", os.path.abspath("/tmp/a.gcode.3mf"), "--plate", "1", "--expect-plate", "smooth",
         "--baseline", os.path.abspath("/tmp/base.json"), "--keepout", "10,20,30,40"], None
    )
    assert mcp.build_argv("printer_slice_diff", {"old_file": "/tmp/a.gcode.3mf", "new_file": "/tmp/b.gcode.3mf", "include_lint": False}) == (
        ["slice-diff", os.path.abspath("/tmp/a.gcode.3mf"), os.path.abspath("/tmp/b.gcode.3mf"), "--no-lint"], None
    )
    v_argv, v_img = mcp.build_argv("printer_layer_view", {
        "file": "/tmp/a.gcode.3mf", "layer": 2, "mode": "support", "finding": "F001", "out_path": "/tmp/out.png",
    })
    assert v_argv == ["view", os.path.abspath("/tmp/a.gcode.3mf"), "--layer", "2", "--mode", "support",
                      "--finding", "F001", "--out", os.path.abspath("/tmp/out.png")]
    assert v_img == {"path": os.path.abspath("/tmp/out.png"), "temp": False, "mime": "image/png", "key": "image"}
    assert mcp.build_argv("workspace_open", {"file": "/tmp/a.3mf", "mode": "assembly", "open_browser": False}) == (
        ["workspace", "open", os.path.abspath("/tmp/a.3mf"), "--mode", "assembly", "--no-browser"], None
    )
    ws_argv, ws_img = mcp.build_argv("workspace_see", {"out_path": "/tmp/ws.png", "timeout_s": 3})
    assert ws_argv == ["workspace", "see", "--timeout", "3.0", "--out", os.path.abspath("/tmp/ws.png")]
    assert ws_img == {"path": os.path.abspath("/tmp/ws.png"), "temp": False, "mime": "image/png", "key": "image"}
    assert mcp.build_argv("workspace_point", {"layer": 5, "pin": [12.5, 30.0], "note": "Look here"}) == (
        ["workspace", "point", "--layer", "5", "--pin", "12.5,30.0", "--note", "Look here"], None
    )
    assert mcp.build_argv("workspace_palette", {"apply": {"p1": {"hex": "#FF0000"}}}) == (
        ["workspace", "palette", "--apply", '{"p1": {"hex": "#FF0000"}}'], None
    )
    assert mcp.build_argv("makerworld_info", {"model": "https://makerworld.com/models/3709942"}) == (
        ["makerworld", "info", "https://makerworld.com/models/3709942"], None
    )
    assert mcp.build_argv("makerworld_download", {
        "model": "3709942", "instance": "4263898", "out_dir": "/tmp/mw", "open_studio": True, "open_browser": False,
    }) == (
        ["makerworld", "download", "3709942", "--instance", "4263898",
         "--dir", os.path.abspath("/tmp/mw"), "--open", "--no-browser"], None
    )
    assert mcp.build_argv("makerworld_parts", {"file": "/tmp/a.3mf"}) == (
        ["makerworld", "parts", os.path.abspath("/tmp/a.3mf")], None
    )
    assert mcp.build_argv("makerworld_remix", {
        "file": "/tmp/src.3mf", "out_path": "/tmp/out.3mf",
        "picks": ["8:1", "34:1@90", "57:7"], "plate_name": "Custom", "bed": "smooth",
        "gap_mm": 8, "slice": True, "open_studio": True, "open_browser": False,
    }) == (
        ["makerworld", "remix", os.path.abspath("/tmp/src.3mf"), "--out", os.path.abspath("/tmp/out.3mf"),
         "--pick", "8:1", "--pick", "34:1@90", "--pick", "57:7", "--plate-name", "Custom",
         "--bed", "smooth", "--gap", "8", "--slice", "--open", "--no-browser"], None
    )
    argv, cam = mcp.build_argv("printer_print", {
        "file": "/tmp/part.gcode.3mf", "plate": 2, "ams": ["A1", "A3"],
        "bed_leveling": False, "timelapse": True, "skip_objects": [4], "dry_run": True,
    })
    assert cam is None
    assert argv == ["--dry-run", "print", os.path.abspath("/tmp/part.gcode.3mf"),
                    "--plate", "2", "--ams", "A1,A3", "--no-level", "--timelapse", "--skip-objects", "4"]

    for tool, bad in [
        ("printer_ams_get", {"slot": "A9"}),
        ("printer_light", {"on": "yes"}),
        ("printer_temp", {"which": "bed", "target_c": True}),
        ("printer_temp", {"which": "bed", "target_c": -1}),
        ("printer_temp", {"which": "bed", "target_c": 111}),
        ("printer_temp", {"which": "bed", "target_c": 500}),
        ("printer_temp", {"which": "nozzle", "target_c": -5}),
        ("printer_temp", {"which": "nozzle", "target_c": 301}),
        ("printer_speed", {"level": "warp"}),
        ("printer_ams_set", {"slot": "A1", "vendor": "SUNLU"}),
        ("printer_ams_set", {"slot": "A1"}),
        ("printer_print", {"file": "/tmp/a.3mf", "plate": 0}),
        ("printer_lint", {"file": "/tmp/a.gcode.3mf", "keepouts": [[1, 2, 3]]}),
        ("printer_layer_view", {"file": "/tmp/a.gcode.3mf", "mode": "bogus"}),
        ("printer_layer_view", {"file": "/tmp/a.gcode.3mf", "size": 50}),
        ("makerworld_info", {}),
        ("makerworld_download", {}),
        ("makerworld_parts", {}),
        ("makerworld_remix", {"file": "/tmp/a.3mf", "out_path": "/tmp/b.3mf", "picks": []}),
        ("makerworld_remix", {"file": "/tmp/a.3mf", "out_path": "/tmp/b.3mf", "picks": ["1:1"], "bed": "glass"}),
    ]:
        try:
            mcp.build_argv(tool, bad)
            raise AssertionError("expected ValueError for %s %r" % (tool, bad))
        except ValueError:
            pass


def test_serve_roundtrip_with_fake_agentctl(tmp_path):
    fake_jpg = b"\xff\xd8\xff\xe0FAKEJPEG\xff\xd9"
    fake_png = b"\x89PNG\r\n\x1a\nFAKEPNG"
    stub = tmp_path / "fake-agentctl"
    stub.write_text(
        "#!%s\n"
        "import json, sys\n"
        "args = sys.argv[1:]\n"
        "if args[0] == 'camera':\n"
        "    open(args[1], 'wb').write(%r)\n"
        "    print(json.dumps({'ok': True, 'frame': args[1], 'bytes': %d, 'exit_code': 0}))\n"
        "elif args[0] == 'view':\n"
        "    out_i = args.index('--out') + 1\n"
        "    open(args[out_i], 'wb').write(%r)\n"
        "    print(json.dumps({'ok': True, 'image': args[out_i], 'layer': 2, 'exit_code': 0}))\n"
        "elif args[0] == 'pause':\n"
        "    print(json.dumps({'ok': False, 'error': 'not yet, start sequence', 'exit_code': 4}))\n"
        "    sys.exit(4)\n"
        "else:\n"
        "    print(json.dumps({'ok': True, 'argv': args, 'exit_code': 0}))\n"
        % (sys.executable, fake_jpg, len(fake_jpg), fake_png)
    )
    stub.chmod(stub.stat().st_mode | stat.S_IXUSR)

    old = mcp.AGENTCTL
    mcp.AGENTCTL = str(stub)
    try:
        kept = tmp_path / "kept.jpg"
        reqs = "\n".join([
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                        "params": {"name": "printer_light", "arguments": {"on": False, "dry_run": True}}}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                        "params": {"name": "printer_pause", "arguments": {}}}),
            json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                        "params": {"name": "printer_camera", "arguments": {}}}),
            json.dumps({"jsonrpc": "2.0", "id": 4, "method": "tools/call",
                        "params": {"name": "printer_camera", "arguments": {"out_path": str(kept)}}}),
            json.dumps({"jsonrpc": "2.0", "id": 5, "method": "tools/call",
                        "params": {"name": "printer_layer_view", "arguments": {"file": "/tmp/a.gcode.3mf", "layer": 2}}}),
            "{bad json",
        ]) + "\n"
        out = io.StringIO()
        mcp.serve(io.StringIO(reqs), out)
        resps = [json.loads(line) for line in out.getvalue().splitlines()]
        assert len(resps) == 6

        # 1: light dry-run succeeded
        r1 = resps[0]["result"]
        assert r1["isError"] is False
        assert json.loads(r1["content"][0]["text"])["argv"] == ["--dry-run", "light", "off"]

        # 2: pause exit 4 -> isError True with error payload
        r2 = resps[1]["result"]
        assert r2["isError"] is True
        assert json.loads(r2["content"][0]["text"])["exit_code"] == 4

        # 3: camera temp mode -> image block + text block, frame path omitted
        r3 = resps[2]["result"]
        assert r3["isError"] is False
        assert r3["content"][0]["type"] == "image"
        assert r3["content"][0]["mimeType"] == "image/jpeg"
        assert base64.b64decode(r3["content"][0]["data"]) == fake_jpg
        assert "frame" not in json.loads(r3["content"][1]["text"])

        # 4: camera with out_path -> saved on disk AND returned inline
        r4 = resps[3]["result"]
        assert r4["isError"] is False and kept.read_bytes() == fake_jpg
        assert json.loads(r4["content"][1]["text"])["frame"] == str(kept)

        # 5: layer_view temp mode -> inline PNG image block + metadata text block
        r5 = resps[4]["result"]
        assert r5["isError"] is False
        assert r5["content"][0]["type"] == "image"
        assert r5["content"][0]["mimeType"] == "image/png"
        assert base64.b64decode(r5["content"][0]["data"]) == fake_png
        assert "image" not in json.loads(r5["content"][1]["text"])

        # 6: parse error -> -32700
        assert resps[5]["error"]["code"] == -32700
    finally:
        mcp.AGENTCTL = old
