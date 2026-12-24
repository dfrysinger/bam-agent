"""End-to-end protocol & fault-injection tests for sim/virtual_printer.py and bin/sim-studio."""
import asyncio
import importlib.machinery
import importlib.util
import json
import pathlib
import ssl
import struct
import threading
import urllib.request

from sim import virtual_printer as vp


def _load_sim_studio():
    repo = pathlib.Path(__file__).resolve().parent.parent
    loader = importlib.machinery.SourceFileLoader("sim_studio", str(repo / "bin" / "sim-studio"))
    spec = importlib.util.spec_from_loader("sim_studio", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def _encode_varint(n):
    out = bytearray()
    while True:
        b = n % 128
        n //= 128
        if n > 0:
            b |= 0x80
        out.append(b)
        if n == 0:
            break
    return bytes(out)


def _mqtt_connect_pkt(client_id, user, pwd):
    vh = b"\x00\x04MQTT\x04\xc2\x00\x3c"  # clean session + user + pass, keepalive 60
    pl = b""
    for s in (client_id, user, pwd):
        b = s.encode("utf-8")
        pl += struct.pack("!H", len(b)) + b
    body = vh + pl
    return bytes([0x10]) + _encode_varint(len(body)) + body


def _mqtt_subscribe_pkt(pid, topic):
    tb = topic.encode("utf-8")
    body = struct.pack("!H", pid) + struct.pack("!H", len(tb)) + tb + b"\x00"
    return bytes([0x82]) + _encode_varint(len(body)) + body


def _mqtt_publish_pkt(topic, obj):
    tb = topic.encode("utf-8")
    mb = json.dumps(obj).encode("utf-8")
    body = struct.pack("!H", len(tb)) + tb + mb
    return bytes([0x30]) + _encode_varint(len(body)) + body


async def _read_pkt(reader):
    b0 = (await asyncio.wait_for(reader.readexactly(1), timeout=5.0))[0]
    mult, length = 1, 0
    while True:
        byte = (await asyncio.wait_for(reader.readexactly(1), timeout=5.0))[0]
        length += (byte & 0x7F) * mult
        if not (byte & 0x80):
            break
        mult *= 128
    payload = await asyncio.wait_for(reader.readexactly(length), timeout=5.0) if length else b""
    return b0, payload


def _parse_publish_payload(payload):
    tlen = struct.unpack("!H", payload[:2])[0]
    topic = payload[2:2 + tlen].decode("utf-8")
    raw = payload[2 + tlen:].decode("utf-8")
    return topic, raw, json.loads(raw)


def test_virtual_printer_protocols_and_http_control(tmp_path):
    """Verify TLS MQTT, 4-space indented JSON, Bind 3000/3002, FTPS upload, and HTTP fault injection."""
    state = vp.VirtualPrinterState(model="H3C", ams_preset="ams_3h", access_code="87654321")
    ca_crt, pr_crt, pr_key = vp.ensure_sim_certs(tmp_path / "certs", state.serial)

    client_ssl = ssl.create_default_context(cafile=str(ca_crt))
    client_ssl.check_hostname = False  # connecting by IP 127.0.0.1 with CN=serial + SAN=IP:127.0.0.1

    async def _exercise():
        printer = vp.VirtualBambuPrinter(
            state, pr_crt, pr_key, bind_ip="127.0.0.1",
            mqtt_port=0, bind_plain_port=0, bind_tls_port=0, ftps_port=0,
            enable_ssdp=False, upload_dir=tmp_path / "uploads",
        )
        await printer.start()
        loop = asyncio.get_running_loop()
        ctl = vp.start_control_http(
            state, printer, loop, host="127.0.0.1", port=0,
            cloud_status_out=tmp_path / "cloud-status.json",
        )
        ctl_port = ctl.server_address[1]
        try:
            # 1. Bad access code is rejected with CONNACK rc=4
            r, w = await asyncio.open_connection("127.0.0.1", printer.actual_ports["mqtt"], ssl=client_ssl)
            w.write(_mqtt_connect_pkt("sim-bad", "bblp", "wrong"))
            await w.drain()
            b0, pl = await _read_pkt(r)
            assert (b0 >> 4) == 2 and pl == b"\x00\x04"
            w.close()

            # 2. Good access code connects, receives 4-space indented push_status for H3C 9-slot AMS 3H
            r, w = await asyncio.open_connection("127.0.0.1", printer.actual_ports["mqtt"], ssl=client_ssl)
            w.write(_mqtt_connect_pkt("sim-ok", "bblp", "87654321"))
            await w.drain()
            b0, pl = await _read_pkt(r)
            assert (b0 >> 4) == 2 and pl == b"\x00\x00"

            w.write(_mqtt_subscribe_pkt(1, f"device/{state.serial}/report"))
            await w.drain()
            b0, _ = await _read_pkt(r)
            assert (b0 >> 4) == 9  # SUBACK
            b0, pl = await _read_pkt(r)
            assert (b0 >> 4) == 3
            topic, raw_json, msg = _parse_publish_payload(pl)
            assert topic == f"device/{state.serial}/report"
            assert "\n    \"print\":" in raw_json, "push_status must use 4-space indent for Studio pre-flight"
            units = msg["print"]["ams"]["ams"]
            assert len(units) == 1 and units[0]["id"] == "32" and units[0]["info"] == "6"
            assert len(units[0]["tray"]) == 9

            # 3. get_version returns H3C product_name and serial
            w.write(_mqtt_publish_pkt(f"device/{state.serial}/request",
                                      {"info": {"command": "get_version", "sequence_id": "42"}}))
            await w.drain()
            _, pl = await _read_pkt(r)
            _, _, vmsg = _parse_publish_payload(pl)
            assert vmsg["info"]["command"] == "get_version"
            assert vmsg["info"]["module"][0]["product_name"] == "H3C"
            assert vmsg["info"]["module"][0]["sn"] == state.serial

            # 4. ledctrl + gcode_line + ams_filament_setting + project_file mutate simulated state
            w.write(_mqtt_publish_pkt(f"device/{state.serial}/request",
                                      {"system": {"command": "ledctrl", "led_node": "chamber_light", "led_mode": "on"}}))
            await w.drain()
            _, pl = await _read_pkt(r)
            _, _, lmsg = _parse_publish_payload(pl)
            assert lmsg["print"]["lights_report"][0]["mode"] == "on"

            w.write(_mqtt_publish_pkt(f"device/{state.serial}/request",
                                      {"print": {"command": "ams_filament_setting", "ams_id": 32,
                                                 "tray_id": 8, "tray_color": "ABCDEF11", "tray_type": "PETG"}}))
            await w.drain()
            _, pl = await _read_pkt(r)
            _, _, amsg = _parse_publish_payload(pl)
            assert amsg["print"]["ams"]["ams"][0]["tray"][8]["tray_color"] == "ABCDEF11"
            assert amsg["print"]["ams"]["ams"][0]["tray"][8]["tray_type"] == "PETG"

            w.write(_mqtt_publish_pkt(f"device/{state.serial}/request",
                                      {"print": {"command": "project_file", "sequence_id": "7",
                                                 "file": "benchy.gcode.3mf", "subtask_name": "benchy"}}))
            await w.drain()
            _, pl = await _read_pkt(r)
            _, _, pmsg = _parse_publish_payload(pl)
            assert pmsg["print"]["command"] == "project_file" and pmsg["print"]["result"] == "SUCCESS"
            w.close()

            # 5. BindServer plain (3000) and TLS (3002) detect handshake
            for port_key, use_ssl in (("bind_plain", False), ("bind_tls", True)):
                br, bw = await asyncio.open_connection(
                    "127.0.0.1", printer.actual_ports[port_key],
                    ssl=client_ssl if use_ssl else None,
                )
                req = json.dumps({"login": {"command": "detect", "sequence_id": "20001"}}).encode()
                bw.write(b"\xa5\xa5" + struct.pack("<H", 4 + len(req) + 2) + req + b"\xa7\xa7")
                await bw.drain()
                hdr = await asyncio.wait_for(br.readexactly(4), timeout=5.0)
                assert hdr[:2] == b"\xa5\xa5"
                tlen = struct.unpack("<H", hdr[2:4])[0]
                rest = await asyncio.wait_for(br.readexactly(tlen - 4), timeout=5.0)
                assert rest[-2:] == b"\xa7\xa7"
                rep = json.loads(rest[:-2].decode())
                assert rep["login"]["model"] == "N10" and rep["login"]["id"] == state.serial
                bw.close()

            # 6. Implicit FTPS upload of a .gcode.3mf file
            fr, fw = await asyncio.open_connection("127.0.0.1", printer.actual_ports["ftps"], ssl=client_ssl)
            assert (await fr.readline()).startswith(b"220")
            for cmd, expect in ((b"USER bblp\r\n", b"331"), (b"PASS 87654321\r\n", b"230"),
                                (b"PBSZ 0\r\n", b"200"), (b"PROT P\r\n", b"200"), (b"TYPE I\r\n", b"200")):
                fw.write(cmd)
                await fw.drain()
                assert (await fr.readline()).startswith(expect)
            fw.write(b"PASV\r\n")
            await fw.drain()
            pasv_line = (await fr.readline()).decode()
            assert pasv_line.startswith("227")
            nums = [int(x) for x in pasv_line.split("(")[1].split(")")[0].split(",")]
            dport = nums[4] * 256 + nums[5]
            dr, dw = await asyncio.open_connection("127.0.0.1", dport, ssl=client_ssl)
            fw.write(b"STOR plate_1.gcode.3mf\r\n")
            await fw.drain()
            assert (await fr.readline()).startswith(b"150")
            dw.write(b"PK\x03\x04SIMULATED-3MF-BYTES")
            await dw.drain()
            dw.close()
            assert (await fr.readline()).startswith(b"226")
            fw.write(b"QUIT\r\n")
            await fw.drain()
            fw.close()
            assert (tmp_path / "uploads" / "plate_1.gcode.3mf").read_bytes() == b"PK\x03\x04SIMULATED-3MF-BYTES"

            # 7. HTTP control API: hot-switch to P3C 7-slot AMS 3P + inject HMS fault
            def _http(method, path, body=None):
                req = urllib.request.Request(
                    f"http://127.0.0.1:{ctl_port}{path}", method=method,
                    data=json.dumps(body).encode() if body is not None else None,
                    headers={"Content-Type": "application/json"},
                )
                with urllib.request.urlopen(req, timeout=5) as resp:
                    return json.loads(resp.read())

            sw = await asyncio.to_thread(_http, "POST", "/preset", {"model": "P3C", "ams_preset": "ams_3p"})
            assert sw["model"] == "P3C" and sw["model_id"] == "N11"
            assert len(sw["cloud_status"]["ams"][0]["tray"]) == 7

            fl = await asyncio.to_thread(_http, "POST", "/fault", {
                "print_error": 50348044,
                "hms": [{"attr": 117440512, "code": 65543}],
                "ams_dry_time": 45,
            })
            assert fl["print_error"] == 50348044 and len(fl["hms"]) == 1
            mirrored = json.loads((tmp_path / "cloud-status.json").read_text())
            assert mirrored["model"] == "P3C" and mirrored["print_error"] == 50348044
            assert mirrored["ams"][0]["dry_time"] == 45
        finally:
            ctl.shutdown()
            await printer.stop()

    asyncio.run(_exercise())


def test_sim_studio_cert_install_and_restore(tmp_path):
    """bin/sim-studio install_cert is idempotent, creates a stock backup, and restore_cert reverts cleanly."""
    sim_studio = _load_sim_studio()
    ca_crt, _, _ = vp.ensure_sim_certs(tmp_path / "ca", "33000S000000001")
    cer = tmp_path / "printer.cer"
    bak = tmp_path / "printer.cer.before-bam-sim"
    stock = "-----BEGIN CERTIFICATE-----\nSTOCK\n-----END CERTIFICATE-----\n"
    cer.write_text(stock, encoding="utf-8")

    r1 = sim_studio.install_cert(ca_crt, cer_path=cer, backup_path=bak)
    assert r1["changed"] is True and bak.read_text() == stock
    assert ca_crt.read_text().strip() in cer.read_text()

    r2 = sim_studio.install_cert(ca_crt, cer_path=cer, backup_path=bak)
    assert r2["changed"] is False

    r3 = sim_studio.restore_cert(cer_path=cer, backup_path=bak)
    assert r3["restored"] is True and cer.read_text() == stock
