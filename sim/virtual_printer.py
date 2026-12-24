#!/usr/bin/env python3
"""Virtual Bambu Lab LAN printer simulator (SSDP + Bind 3000/3002 + TLS MQTT 8883 + FTPS + HTTP control API).

Lets stock Bambu Studio (with our test CA trusted in printer.cer) AND bam-agent's workspace/CLI
connect to any simulated Bambu Lab printer model, AMS configuration, filament color set, or fault
state without physical hardware.

Protocol details match real Bambu printers (and Bambu Studio 02.09.x expectations):
  - push_status payloads are 4-space indented JSON (compact JSON trips Studio's Send pre-flight).
  - Bind/detect uses 0xA5A5 + uint16_le(total_len) + JSON + 0xA7A7 on TCP 3000 (plain) / 3002 (TLS).
  - AMS unit wire types follow Studio's DevAmsType (info bits 0..3):
      1 = AMS (4 slots, units 0..3 -> A1..D4)
      2 = AMS Lite (4 slots, unit 0)
      3 = AMS 2 Pro (4 slots, units 0..3, drying-capable)
      4 = AMS-HT (1 slot, units 128..135)
      6 = AMS 3H (H3C 9-slot rack AMS, unit 32, tray_state=27 when in hotend)
      7 = AMS 3P (P3C 7-slot rack AMS, unit 33, nozzle_rack snow=(unit<<8)|slot)
"""
import argparse
import asyncio
import copy
import json
import os
import re
import socket
import ssl
import struct
import subprocess
import tempfile
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from sim import fake_camera

# Official Bambu Studio model_id -> spec (from BambuStudio.app Resources/printers/*.json)
MODEL_SPECS = {
    "P1S": {"model_id": "C12", "product_name": "P1S", "serial_prefix": "01P", "default_ams": "ams_1",
            "bed_mm": [256, 256], "max_nozzle_c": 300, "max_bed_c": 110, "chamber_heater": False, "nozzle_count": 1,
            "cameras": ["liveview"]},
    "P1P": {"model_id": "C11", "product_name": "P1P", "serial_prefix": "01S", "default_ams": "none",
            "bed_mm": [256, 256], "max_nozzle_c": 300, "max_bed_c": 100, "chamber_heater": False, "nozzle_count": 1,
            "cameras": ["liveview"]},
    "P2S": {"model_id": "N7", "product_name": "P2S", "serial_prefix": "01P", "default_ams": "ams_2pro",
            "bed_mm": [256, 256], "max_nozzle_c": 300, "max_bed_c": 110, "chamber_heater": False, "nozzle_count": 1,
            "cameras": ["liveview", "nozzle"]},
    "X1C": {"model_id": "BL-P001", "product_name": "X1 Carbon", "serial_prefix": "00M", "default_ams": "ams_1",
            "bed_mm": [256, 256], "max_nozzle_c": 300, "max_bed_c": 120, "chamber_heater": False, "nozzle_count": 1,
            "cameras": ["liveview"]},
    "X1E": {"model_id": "C13", "product_name": "X1E", "serial_prefix": "03W", "default_ams": "ams_1",
            "bed_mm": [256, 256], "max_nozzle_c": 320, "max_bed_c": 120, "chamber_heater": True, "nozzle_count": 1,
            "cameras": ["liveview"]},
    "A1": {"model_id": "N2S", "product_name": "A1", "serial_prefix": "039", "default_ams": "ams_lite",
           "bed_mm": [256, 256], "max_nozzle_c": 300, "max_bed_c": 100, "chamber_heater": False, "nozzle_count": 1,
           "cameras": ["liveview"]},
    "A1_MINI": {"model_id": "N1", "product_name": "A1 mini", "serial_prefix": "030", "default_ams": "ams_lite",
                "bed_mm": [180, 180], "max_nozzle_c": 300, "max_bed_c": 80, "chamber_heater": False, "nozzle_count": 1,
                "cameras": ["liveview"]},
    "H2S": {"model_id": "O1S", "product_name": "H2S", "serial_prefix": "093", "default_ams": "ams_2pro",
            "bed_mm": [340, 320], "max_nozzle_c": 350, "max_bed_c": 120, "chamber_heater": True, "nozzle_count": 1,
            "cameras": ["liveview", "nozzle"]},
    "H2D": {"model_id": "O1D", "product_name": "H2D", "serial_prefix": "094", "default_ams": "ams_2pro_ht",
            "bed_mm": [350, 320], "max_nozzle_c": 350, "max_bed_c": 120, "chamber_heater": True, "nozzle_count": 2,
            "cameras": ["liveview", "nozzle", "birdseye"]},
    "H2C": {"model_id": "O1C2", "product_name": "H2C", "serial_prefix": "094", "default_ams": "ams_2pro_ht",
            "bed_mm": [350, 320], "max_nozzle_c": 350, "max_bed_c": 120, "chamber_heater": True, "nozzle_count": 2,
            "cameras": ["liveview", "nozzle", "birdseye"]},
    "P3C": {"model_id": "N11", "product_name": "P3C", "serial_prefix": "331", "default_ams": "ams_3p",
            "bed_mm": [256, 256], "max_nozzle_c": 300, "max_bed_c": 110, "chamber_heater": False, "nozzle_count": 7,
            "cameras": ["liveview", "nozzle"]},
    "H3C": {"model_id": "N10", "product_name": "H3C", "serial_prefix": "330", "default_ams": "ams_3h",
            "bed_mm": [330, 320], "max_nozzle_c": 350, "max_bed_c": 120, "chamber_heater": True, "nozzle_count": 9,
            "cameras": ["liveview", "nozzle", "birdseye"]},
}

_PALETTE_9 = [
    ("PLA", "Bambu PLA Basic", "FF3B30FF", "GFA00"),
    ("PLA", "Bambu PLA Basic", "34C759FF", "GFA00"),
    ("PLA", "Bambu PLA Basic", "007AFFFF", "GFA00"),
    ("PETG", "Bambu PETG HF", "FFCC00FF", "GFG02"),
    ("PLA", "Bambu PLA Matte", "FFFFFFFF", "GFA01"),
    ("PLA", "Bambu PLA Matte", "111111FF", "GFA01"),
    ("PLA", "Bambu PLA Silk", "00C7BEFF", "GFA05"),
    ("ABS", "Bambu ABS", "AF52DEFF", "GFB00"),
    ("TPU", "Bambu TPU 95A HF", "FF9500FF", "GFU01"),
]

SSDP_MULTICAST_ADDR = "239.255.255.250"
SSDP_PORT = 2021
BAMBU_SEARCH_TARGET = "urn:bambulab-com:device:3dprinter:1"


def _make_trays(count, offset=0, empty_slots=(), rack_state=None):
    trays = []
    for i in range(count):
        if i in empty_slots:
            trays.append({"id": str(i)})
            continue
        mat, brand, col, idx = _PALETTE_9[(i + offset) % len(_PALETTE_9)]
        tr = {
            "id": str(i),
            "tray_type": mat,
            "tray_sub_brands": brand,
            "tray_color": col,
            "remain": max(10, 90 - ((i * 7 + offset * 5) % 75)),
            "tray_info_idx": idx,
            "tag_uid": "SIM%02d%011d" % (offset, i + 1),
            "nozzle_temp_min": "190" if mat == "PLA" else "230",
            "nozzle_temp_max": "230" if mat == "PLA" else "270",
            "bed_temp": "55" if mat == "PLA" else "80",
            "k": 0.02,
        }
        if rack_state is not None:
            tr["state"] = rack_state
        trays.append(tr)
    return trays


def build_ams_topology(preset):
    """Return (ams_units_list, nozzle_rack_list) for a named AMS topology preset."""
    preset = str(preset or "ams_1").lower()
    if preset == "none":
        return [], []
    if preset == "ams_1":
        return [{"id": "0", "humidity": "3", "humidity_raw": "28", "temp": "24.0", "info": "1",
                 "dry_time": 0, "tray": _make_trays(4, offset=0)}], []
    if preset == "ams_lite":
        return [{"id": "0", "humidity": "3", "humidity_raw": "35", "temp": "23.0", "info": "2",
                 "dry_time": 0, "tray": _make_trays(4, offset=1)}], []
    if preset == "ams_2pro":
        return [{"id": "0", "humidity": "4", "humidity_raw": "18", "temp": "25.5", "info": "3",
                 "dry_time": 0, "tray": _make_trays(4, offset=0)}], []
    if preset == "ams_2":
        return [
            {"id": "0", "humidity": "3", "humidity_raw": "28", "temp": "24.0", "info": "1",
             "dry_time": 0, "tray": _make_trays(4, offset=0)},
            {"id": "1", "humidity": "4", "humidity_raw": "20", "temp": "24.5", "info": "3",
             "dry_time": 0, "tray": _make_trays(4, offset=4)},
        ], []
    if preset == "ams_4":
        return [
            {"id": str(u), "humidity": "4", "humidity_raw": str(20 + u * 3), "temp": "24.0",
             "info": "3" if u % 2 else "1", "dry_time": 0,
             "tray": _make_trays(4, offset=u * 4, empty_slots=(3,) if u == 3 else ())}
            for u in range(4)
        ], []
    if preset == "ams_2pro_ht":
        return [
            {"id": "0", "humidity": "4", "humidity_raw": "16", "temp": "26.0", "info": "3",
             "dry_time": 0, "tray": _make_trays(4, offset=0)},
            {"id": "128", "humidity": "5", "humidity_raw": "12", "temp": "27.0", "info": "4",
             "dry_time": 0, "tray": _make_trays(1, offset=7)},
            {"id": "129", "humidity": "5", "humidity_raw": "14", "temp": "25.0", "info": "4",
             "dry_time": 0, "tray": _make_trays(1, offset=8)},
        ], []
    if preset == "ams_3p":
        # P3C 7-slot AMS 3P: unit id=33, DevAmsType=7 (ZMULTI_B), 7 trays (0..6)
        unit = {"id": "33", "humidity": "4", "humidity_raw": "22", "temp": "24.5", "info": "7",
                "dry_time": 0, "tray": _make_trays(7, offset=0, rack_state=27)}
        rack = [{"id": i, "snow": (33 << 8) | i} for i in range(7)]
        return [unit], rack
    if preset == "ams_3h":
        # H3C 9-slot AMS 3H: unit id=32, DevAmsType=6 (ZMULTI_A), 9 trays (0..8)
        unit = {"id": "32", "humidity": "5", "humidity_raw": "15", "temp": "42.0", "info": "6",
                "dry_time": 0, "tray": _make_trays(9, offset=0, rack_state=27)}
        rack = [{"id": i, "snow": (32 << 8) | i} for i in range(9)]
        return [unit], rack
    if preset == "mixed_h3c_ht":
        units, rack = build_ams_topology("ams_3h")
        units.append({"id": "128", "humidity": "5", "humidity_raw": "12", "temp": "65.0", "info": "4",
                      "dry_time": 90, "tray": _make_trays(1, offset=8)})
        return units, rack
    raise ValueError("unknown AMS topology preset: %r" % preset)


def ensure_sim_certs(cert_dir, serial, san_ips=("127.0.0.1",)):
    """Generate (or reuse) a local CA and per-serial TLS certificate via openssl CLI."""
    cert_dir = Path(cert_dir)
    cert_dir.mkdir(parents=True, exist_ok=True)
    ca_crt = cert_dir / "sim_ca.crt"
    ca_key = cert_dir / "sim_ca.key"
    if not (ca_crt.is_file() and ca_key.is_file()):
        ca_ext = cert_dir / "sim_ca.ext"
        ca_ext.write_text(
            "[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n"
            "[dn]\nCN=BamAgent Virtual Printer CA\n"
            "[v3_ca]\nbasicConstraints=critical,CA:TRUE\n"
            "keyUsage=critical,keyCertSign,cRLSign\n"
            "subjectKeyIdentifier=hash\n"
            "authorityKeyIdentifier=keyid:always,issuer\n",
            encoding="utf-8",
        )
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650",
             "-keyout", str(ca_key), "-out", str(ca_crt), "-config", str(ca_ext)],
            check=True, capture_output=True,
        )
    pr_crt = cert_dir / f"{serial}.crt"
    pr_key = cert_dir / f"{serial}.key"
    pr_csr = cert_dir / f"{serial}.csr"
    ext_cnf = cert_dir / f"{serial}.ext"
    san = ",".join([f"IP:{ip}" for ip in san_ips] + ["DNS:localhost"])
    ext_cnf.write_text(
        "basicConstraints=critical,CA:FALSE\n"
        "keyUsage=critical,digitalSignature,keyEncipherment\n"
        "extendedKeyUsage=serverAuth\n"
        "subjectKeyIdentifier=hash\n"
        "authorityKeyIdentifier=keyid,issuer\n"
        f"subjectAltName={san}\n",
        encoding="utf-8",
    )
    subprocess.run(
        ["openssl", "req", "-newkey", "rsa:2048", "-nodes",
         "-keyout", str(pr_key), "-out", str(pr_csr),
         "-subj", f"/CN={serial}"],
        check=True, capture_output=True,
    )
    subprocess.run(
        ["openssl", "x509", "-req", "-in", str(pr_csr),
         "-CA", str(ca_crt), "-CAkey", str(ca_key), "-CAcreateserial",
         "-out", str(pr_crt), "-days", "365", "-extfile", str(ext_cnf)],
        check=True, capture_output=True,
    )
    return ca_crt, pr_crt, pr_key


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


def _mqtt_publish_packet(topic, payload):
    tb = topic.encode("utf-8")
    # 4-space indented JSON matches real Bambu firmware and satisfies Studio's Send pre-flight.
    mb = json.dumps(payload, indent=4).encode("utf-8")
    body = struct.pack("!H", len(tb)) + tb + mb
    return bytes([0x30]) + _encode_varint(len(body)) + body


class VirtualPrinterState:
    """Thread-safe simulated printer state, AMS slots, fault injection, and command log."""

    def __init__(self, model="P1S", ams_preset=None, serial=None, name=None, access_code="12345678"):
        self._lock = threading.RLock()
        self.access_code = str(access_code)
        self.commands = []
        self.uploaded_files = []
        self._seq = 1
        self._queue_items = {}
        self._queue_next_id = 1
        self.apply_preset(model=model, ams_preset=ams_preset, serial=serial, name=name)

    def apply_preset(self, model="P1S", ams_preset=None, serial=None, name=None):
        with self._lock:
            key = str(model or "P1S").upper().replace(" ", "_").replace("-", "_")
            if key not in MODEL_SPECS:
                raise ValueError("unknown printer model %r (valid: %s)" % (model, sorted(MODEL_SPECS)))
            spec = MODEL_SPECS[key]
            self.model_key = key
            self.spec = dict(spec)
            self.model_id = spec["model_id"]
            self.product_name = spec["product_name"]
            self.serial = serial or ("%s00S000000001" % spec["serial_prefix"])
            self.name = name or ("Sim-%s" % self.product_name.replace(" ", "-"))
            self.ams_preset = ams_preset or spec["default_ams"]
            self.ams_units, self.nozzle_rack = build_ams_topology(self.ams_preset)
            self.gcode_state = "IDLE"
            self.subtask_name = ""
            self.gcode_file = ""
            self.layer_num = 0
            self.total_layer_num = 0
            self.mc_percent = 0
            self.mc_remaining_time = 0
            self.stg_cur = 255
            self.bed_temper = 23.5
            self.bed_target_temper = 0.0
            self.nozzle_temper = 24.0
            self.nozzle_target_temper = 0.0
            self.nozzle_right_temper = 24.0 if spec["nozzle_count"] == 2 else None
            self.nozzle_right_target_temper = 0.0 if spec["nozzle_count"] == 2 else None
            self.active_nozzle = 0
            self.chamber_temper = 25.0
            self.chamber_target_temper = 0.0
            self.fans = {"part": 0.0, "aux": 0.0, "chamber": 0.0}
            self.spd_lvl = 2
            self.spd_mag = 100
            self.chamber_light = True
            self.plug_state = "ON"
            self.plug_power_w = 14.2
            self.print_error = 0
            self.hms = []
            self.offline = False
            self.tray_now = "255"
            self.active_slot = None
            self._sim_stop = threading.Event()
            self._sim_thread = None
            self._sim_step = 0
            self.vt_tray = {
                "id": "254", "tray_type": "PLA", "tray_sub_brands": "Generic PLA",
                "tray_color": "888888FF", "remain": -1, "k": 0.02,
            }

    def _loaded_slot_labels(self):
        labels = []
        for u in self.ams_units:
            uid = int(u.get("id") or 0)
            for tr in u.get("tray") or []:
                if tr.get("tray_type") or tr.get("tray_color"):
                    tid = int(tr.get("id") or 0)
                    if uid >= 128:
                        labels.append("HT%d" % (uid - 127))
                    elif uid in (32, 33):
                        labels.append("A%d" % (tid + 1))
                    elif 0 <= uid <= 3:
                        labels.append("%s%d" % (chr(ord("A") + uid), tid + 1))
        return labels or ["EXT"]

    def step_simulated_print(self, step_idx=None, total_steps=20, fail_at=None, subtask="sim_multicolor.gcode.3mf"):
        """Advance a simulated print lifecycle by one deterministic telemetry step."""
        with self._lock:
            if step_idx is None:
                self._sim_step += 1
                idx = self._sim_step
            else:
                idx = int(step_idx)
                self._sim_step = idx
            total_steps = max(4, int(total_steps))
            total_layers = max(10, total_steps * 2)
            slots = self._loaded_slot_labels()
            self.subtask_name = subtask
            self.gcode_file = subtask
            self.total_layer_num = total_layers
            self.offline = False
            self.plug_state = "ON"

            if fail_at is not None and idx >= int(fail_at):
                self.gcode_state = "FAILED"
                self.stg_cur = 35
                self.print_error = 50348044
                self.hms = [{"attr": 117440512, "code": 65543, "msg": "Spaghetti or nozzle clump detected"}]
                self.nozzle_target_temper = 0.0
                self.bed_target_temper = 0.0
                self.chamber_target_temper = 0.0
                self.fans = {"part": 100.0, "aux": 0.0, "chamber": 80.0}
                self.plug_power_w = 28.0
                return self.build_cloud_status()

            self.print_error = 0
            self.hms = []
            if idx <= 2:
                self.gcode_state = "PREPARE"
                self.layer_num = 0
                self.mc_percent = min(5, idx * 2)
                self.mc_remaining_time = 45
                self.stg_cur = [2, 1, 19][idx]
                self.bed_target_temper = 65.0
                self.bed_temper = round(35.0 + idx * 14.0, 1)
                self.nozzle_target_temper = 220.0
                self.nozzle_temper = round(140.0 + idx * 38.0, 1)
                if self.nozzle_right_temper is not None:
                    self.nozzle_right_target_temper = 215.0
                    self.nozzle_right_temper = round(130.0 + idx * 35.0, 1)
                if self.spec.get("chamber_heater"):
                    self.chamber_target_temper = 55.0
                    self.chamber_temper = round(32.0 + idx * 9.0, 1)
                self.fans = {"part": 0.0, "aux": 0.0, "chamber": 20.0}
                self.active_slot = slots[0]
                self.plug_power_w = 480.0
            elif idx < total_steps:
                frac = (idx - 2) / float(max(1, total_steps - 2))
                self.gcode_state = "RUNNING"
                self.layer_num = max(1, int(round(frac * total_layers)))
                self.mc_percent = max(5, min(99, int(round(frac * 100))))
                self.mc_remaining_time = max(1, int(round((1.0 - frac) * 42)))
                self.stg_cur = 4 if (idx % 4 == 0 and len(slots) > 1) else 0
                self.bed_target_temper = 65.0
                self.bed_temper = round(65.0 + ((idx % 3) - 1) * 0.4, 1)
                self.nozzle_target_temper = 220.0
                self.nozzle_temper = round(220.0 + ((idx % 5) - 2) * 0.7, 1)
                if self.nozzle_right_temper is not None:
                    self.active_nozzle = idx % 2
                    self.nozzle_right_target_temper = 215.0 if self.active_nozzle == 1 else 150.0
                    self.nozzle_right_temper = round(self.nozzle_right_target_temper + ((idx % 3) - 1) * 0.6, 1)
                elif self.spec.get("nozzle_count", 1) > 2:
                    self.active_nozzle = idx % self.spec["nozzle_count"]
                if self.spec.get("chamber_heater"):
                    self.chamber_target_temper = 55.0
                    self.chamber_temper = round(54.8 + ((idx % 3) - 1) * 0.5, 1)
                else:
                    self.chamber_temper = round(34.0 + frac * 6.0, 1)
                self.fans = {"part": 80.0 if self.layer_num > 2 else 0.0, "aux": 40.0, "chamber": 50.0}
                self.active_slot = slots[(idx // 2) % len(slots)]
                self.plug_power_w = 185.0
            else:
                self.gcode_state = "FINISH"
                self.layer_num = total_layers
                self.mc_percent = 100
                self.mc_remaining_time = 0
                self.stg_cur = 255
                self.nozzle_target_temper = 0.0
                self.bed_target_temper = 0.0
                self.chamber_target_temper = 0.0
                self.nozzle_temper = 68.0
                self.bed_temper = 42.0
                if self.nozzle_right_temper is not None:
                    self.nozzle_right_target_temper = 0.0
                    self.nozzle_right_temper = 55.0
                self.fans = {"part": 0.0, "aux": 0.0, "chamber": 30.0}
                self.plug_power_w = 18.0
            return self.build_cloud_status()

    def start_print_simulation(self, duration_s=30.0, steps=20, fail_at=None,
                               subtask="sim_multicolor.gcode.3mf", on_step=None):
        self.stop_print_simulation()
        self._sim_stop.clear()
        self._sim_step = -1
        interval = max(0.05, float(duration_s) / float(max(1, steps)))

        def _runner():
            for i in range(int(steps) + 1):
                if self._sim_stop.is_set():
                    break
                st = self.step_simulated_print(step_idx=i, total_steps=steps, fail_at=fail_at, subtask=subtask)
                if on_step is not None:
                    try:
                        on_step(st)
                    except Exception:
                        pass
                if st.get("state") in ("FINISH", "FAILED"):
                    break
                if self._sim_stop.wait(interval):
                    break

        self._sim_thread = threading.Thread(target=_runner, daemon=True)
        self._sim_thread.start()

    def stop_print_simulation(self):
        self._sim_stop.set()
        t = self._sim_thread
        if t is not None and t.is_alive() and t is not threading.current_thread():
            t.join(timeout=1.5)
        self._sim_thread = None

    def inject_fault(self, patch):
        """Mutate simulated state for error/edge-case testing (HMS, print_error, drying, progress, offline)."""
        with self._lock:
            if "gcode_state" in patch:
                self.gcode_state = str(patch["gcode_state"]).upper()
            for field in ("subtask_name", "gcode_file"):
                if field in patch:
                    setattr(self, field, str(patch[field]))
            for field in ("layer_num", "total_layer_num", "mc_percent", "mc_remaining_time",
                          "stg_cur", "spd_lvl", "spd_mag", "print_error"):
                if field in patch:
                    setattr(self, field, int(patch[field]))
            for field in ("bed_temper", "bed_target_temper", "nozzle_temper",
                          "nozzle_target_temper", "chamber_temper", "chamber_target_temper"):
                if field in patch:
                    setattr(self, field, float(patch[field]))
            if "chamber_light" in patch:
                self.chamber_light = bool(patch["chamber_light"])
            if "offline" in patch:
                self.offline = bool(patch["offline"])
            if "hms" in patch and isinstance(patch["hms"], list):
                self.hms = copy.deepcopy(patch["hms"])
            if "tray_now" in patch:
                self.tray_now = str(patch["tray_now"])
            if "ams_dry_time" in patch and self.ams_units:
                self.ams_units[0]["dry_time"] = int(patch["ams_dry_time"])
            if "tray_color" in patch and isinstance(patch["tray_color"], dict):
                # {"unit_id": "0", "tray_id": "0", "color": "808080FF", "type": "PLA"}
                u_id = str(patch["tray_color"].get("unit_id", self.ams_units[0]["id"] if self.ams_units else "0"))
                t_id = str(patch["tray_color"].get("tray_id", "0"))
                for u in self.ams_units:
                    if str(u.get("id")) == u_id:
                        for tr in u.get("tray") or []:
                            if str(tr.get("id")) == t_id:
                                if "color" in patch["tray_color"]:
                                    tr["tray_color"] = str(patch["tray_color"]["color"])
                                if "type" in patch["tray_color"]:
                                    tr["tray_type"] = str(patch["tray_color"]["type"])

    def handle_command(self, msg):
        """Process an incoming Bambu MQTT request JSON and return optional response payload."""
        with self._lock:
            self.commands.append({"ts": time.time(), "msg": copy.deepcopy(msg)})
            if "info" in msg and (msg["info"] or {}).get("command") == "get_version":
                seq = str(msg["info"].get("sequence_id", "0"))
                return {
                    "info": {
                        "command": "get_version",
                        "sequence_id": seq,
                        "module": [
                            {"name": "ota", "product_name": self.product_name, "sw_ver": "01.07.00.00",
                             "sw_new_ver": "", "hw_ver": "OTA", "sn": self.serial, "flag": 0},
                            {"name": "mc", "product_name": self.product_name, "sw_ver": "00.00.28.44",
                             "sw_new_ver": "", "hw_ver": "MC07", "sn": self.serial, "flag": 0},
                        ],
                    }
                }
            if "pushing" in msg and (msg["pushing"] or {}).get("command") == "pushall":
                return self.build_push_status()
            if "system" in msg and isinstance(msg["system"], dict):
                cmd = msg["system"].get("command")
                if cmd == "ledctrl" and msg["system"].get("led_node") == "chamber_light":
                    self.chamber_light = str(msg["system"].get("led_mode", "")).lower() == "on"
                    return self.build_push_status()
            if "print" in msg and isinstance(msg["print"], dict):
                p = msg["print"]
                cmd = p.get("command")
                if cmd == "print_speed":
                    lvl = int(p.get("param") or 2)
                    self.spd_lvl = lvl
                    self.spd_mag = {1: 50, 2: 100, 3: 124, 4: 166}.get(lvl, 100)
                elif cmd == "pause":
                    if self.gcode_state == "RUNNING":
                        self.gcode_state = "PAUSE"
                elif cmd == "resume":
                    if self.gcode_state == "PAUSE":
                        self.gcode_state = "RUNNING"
                elif cmd == "stop":
                    self.gcode_state = "IDLE"
                    self.mc_percent = 0
                    self.layer_num = 0
                elif cmd == "gcode_line":
                    param = str(p.get("param") or "")
                    m_bed = re.search(r"M140\s+S(\d+(?:\.\d+)?)", param)
                    m_noz = re.search(r"M104\s+S(\d+(?:\.\d+)?)", param)
                    if m_bed:
                        self.bed_target_temper = float(m_bed.group(1))
                    if m_noz:
                        self.nozzle_target_temper = float(m_noz.group(1))
                elif cmd == "ams_filament_setting":
                    u_id = str(p.get("ams_id", "0"))
                    t_id = str(p.get("tray_id", "0"))
                    for u in self.ams_units:
                        if str(u.get("id")) == u_id:
                            for tr in u.get("tray") or []:
                                if str(tr.get("id")) == t_id:
                                    if p.get("tray_color"):
                                        tr["tray_color"] = str(p["tray_color"])
                                    if p.get("tray_type"):
                                        tr["tray_type"] = str(p["tray_type"])
                                    if p.get("tray_info_idx"):
                                        tr["tray_info_idx"] = str(p["tray_info_idx"])
                elif cmd == "ams_change_filament":
                    self.tray_now = str(p.get("target", "255"))
                elif cmd == "unload_filament":
                    self.tray_now = "255"
                elif cmd == "project_file":
                    self.gcode_state = "PREPARE"
                    self.gcode_file = str(p.get("file") or p.get("url") or "job.gcode.3mf")
                    self.subtask_name = str(p.get("subtask_name") or Path(self.gcode_file).stem)
                    self.layer_num = 0
                    self.total_layer_num = int(p.get("total_layer_num") or 20)
                    return {
                        "print": {
                            "command": "project_file",
                            "sequence_id": str(p.get("sequence_id") or "0"),
                            "param": str(p.get("param") or "Metadata/plate_1.gcode"),
                            "subtask_name": self.subtask_name,
                            "gcode_state": "PREPARE",
                            "gcode_file": self.gcode_file,
                            "gcode_file_prepare_percent": "100",
                            "result": "SUCCESS",
                            "msg": 0,
                        }
                    }
                return self.build_push_status()
            return None

    def build_push_status(self):
        with self._lock:
            self._seq += 1
            exist_bits = 0
            for u in self.ams_units:
                try:
                    uid = int(u["id"])
                    if uid < 16:
                        exist_bits |= (1 << uid)
                except (KeyError, TypeError, ValueError):
                    pass
            pblock = {
                "sequence_id": str(self._seq),
                "command": "push_status",
                "msg": 0,
                "gcode_state": self.gcode_state,
                "gcode_file": self.gcode_file,
                "gcode_file_prepare_percent": "100",
                "subtask_name": self.subtask_name,
                "mc_print_stage": "2" if self.gcode_state == "RUNNING" else "",
                "mc_percent": self.mc_percent,
                "mc_remaining_time": self.mc_remaining_time,
                "wifi_signal": "-42dBm",
                "print_error": self.print_error,
                "bed_temper": self.bed_temper,
                "bed_target_temper": self.bed_target_temper,
                "nozzle_temper": self.nozzle_temper,
                "nozzle_target_temper": self.nozzle_target_temper,
                "chamber_temper": self.chamber_temper,
                "cooling_fan_speed": "0",
                "big_fan1_speed": "0",
                "big_fan2_speed": "0",
                "heatbreak_fan_speed": "0",
                "spd_lvl": self.spd_lvl,
                "spd_mag": self.spd_mag,
                "stg": [],
                "stg_cur": self.stg_cur,
                "layer_num": self.layer_num,
                "total_layer_num": self.total_layer_num,
                "home_flag": 256,
                "sdcard": True,
                "storage": {"free": 1_000_000_000, "total": 32_000_000_000},
                "ams_status": 0,
                "ams": {
                    "ams": copy.deepcopy(self.ams_units),
                    "ams_exist_bits": "%x" % exist_bits,
                    "tray_now": self.tray_now,
                    "version": 1,
                },
                "vt_tray": copy.deepcopy(self.vt_tray),
                "lights_report": [{"node": "chamber_light", "mode": "on" if self.chamber_light else "off"}],
                "online": {"ahb": True, "rfid": True, "version": 7},
                "hms": copy.deepcopy(self.hms),
            }
            if self.nozzle_rack:
                pblock["device"] = {"extruder": {"info": copy.deepcopy(self.nozzle_rack)}}
            if self.spec.get("chamber_heater"):
                pblock["ctc"] = {"info": {"temp": int(self.chamber_temper), "target": int(self.chamber_target_temper)}}
            return {"print": pblock}

    def build_cloud_status(self):
        """Return a bam-agent cloud-status.json / printer-gateway compatible status dict."""
        with self._lock:
            ams_list = []
            for u in self.ams_units:
                trays = []
                for tr in u.get("tray") or []:
                    has_spool = bool(tr.get("tray_type") or tr.get("tray_color"))
                    trays.append({
                        "id": int(tr.get("id", 0)),
                        "exists": has_spool,
                        "tray_type": tr.get("tray_type", ""),
                        "tray_sub_brands": tr.get("tray_sub_brands", ""),
                        "tray_color": tr.get("tray_color", ""),
                        "remain": tr.get("remain"),
                        "tray_info_idx": tr.get("tray_info_idx", ""),
                        "tag_uid": tr.get("tag_uid", ""),
                        "state": tr.get("state"),
                    })
                ams_list.append({
                    "id": int(u["id"]),
                    "info": u.get("info", "1"),
                    "humidity_level": int(u.get("humidity") or 0),
                    "humidity_pct": int(u.get("humidity_raw") or 0),
                    "temp": float(u.get("temp") or 24.0),
                    "dry_time": int(u.get("dry_time") or 0),
                    "tray": trays,
                })
            return {
                "connected": not self.offline,
                "online": not self.offline,
                "updated_at": time.time(),
                "status_age_s": 0.1,
                "model": self.model_key,
                "model_id": self.model_id,
                "serial": self.serial,
                "state": "OFFLINE" if self.offline else self.gcode_state,
                "subtask_name": self.subtask_name,
                "layer_num": self.layer_num,
                "total_layers": self.total_layer_num,
                "progress": self.mc_percent,
                "remaining_time": self.mc_remaining_time,
                "stg_cur": self.stg_cur,
                "chamber_light": self.chamber_light,
                "speed_level": self.spd_lvl,
                "speed_pct": self.spd_mag,
                "tray_now": self.tray_now,
                "active_slot": self.active_slot,
                "active_nozzle": self.active_nozzle,
                "bed_mm": list(self.spec.get("bed_mm") or [256, 256]),
                "cameras": list(self.spec.get("cameras") or ["liveview"]),
                "temperatures": {
                    "bed": self.bed_temper,
                    "bed_target": self.bed_target_temper,
                    "nozzle": self.nozzle_temper,
                    "nozzle_target": self.nozzle_target_temper,
                    "nozzle_right": self.nozzle_right_temper,
                    "nozzle_right_target": self.nozzle_right_target_temper,
                    "chamber": self.chamber_temper,
                    "chamber_target": self.chamber_target_temper if self.spec.get("chamber_heater") else None,
                },
                "fans": dict(self.fans),
                "ams": ams_list,
                "nozzle_rack": copy.deepcopy(self.nozzle_rack),
                "vt_tray": copy.deepcopy(self.vt_tray),
                "hms_errors": copy.deepcopy(self.hms),
                "print_error": self.print_error,
            }

    def snapshot(self):
        with self._lock:
            return {
                "model": self.model_key,
                "model_id": self.model_id,
                "product_name": self.product_name,
                "serial": self.serial,
                "name": self.name,
                "ams_preset": self.ams_preset,
                "offline": self.offline,
                "gcode_state": self.gcode_state,
                "print_error": self.print_error,
                "hms": copy.deepcopy(self.hms),
                "commands_count": len(self.commands),
                "uploaded_files": list(self.uploaded_files),
                "cloud_status": self.build_cloud_status(),
            }


async def _read_mqtt_packet(reader):
    hdr = await reader.readexactly(1)
    b0 = hdr[0]
    mult = 1
    length = 0
    while True:
        byte = (await reader.readexactly(1))[0]
        length += (byte & 0x7F) * mult
        if not (byte & 0x80):
            break
        mult *= 128
    payload = await reader.readexactly(length) if length else b""
    return b0, payload


def _parse_connect_credentials(payload):
    """Extract (username, password) from MQTT CONNECT variable header + payload."""
    idx = 0
    if len(payload) < 10:
        return "", ""
    proto_len = struct.unpack("!H", payload[idx:idx + 2])[0]
    idx += 2 + proto_len
    if idx + 4 > len(payload):
        return "", ""
    flags = payload[idx + 1]
    idx += 4  # level + flags + keepalive(2)
    cid_len = struct.unpack("!H", payload[idx:idx + 2])[0]
    idx += 2 + cid_len
    if flags & 0x04:  # will flag
        wtopic_len = struct.unpack("!H", payload[idx:idx + 2])[0]
        idx += 2 + wtopic_len
        wmsg_len = struct.unpack("!H", payload[idx:idx + 2])[0]
        idx += 2 + wmsg_len
    user = ""
    pwd = ""
    if flags & 0x80:
        ulen = struct.unpack("!H", payload[idx:idx + 2])[0]
        idx += 2
        user = payload[idx:idx + ulen].decode("utf-8", "replace")
        idx += ulen
    if flags & 0x40:
        plen = struct.unpack("!H", payload[idx:idx + 2])[0]
        idx += 2
        pwd = payload[idx:idx + plen].decode("utf-8", "replace")
    return user, pwd


class VirtualBambuPrinter:
    """Async multi-protocol virtual Bambu printer (MQTT TLS, Bind 3000/3002, SSDP 2021, FTPS)."""

    def __init__(self, state, cert_path, key_path, bind_ip="127.0.0.1",
                 mqtt_port=8883, bind_plain_port=3000, bind_tls_port=3002,
                 ftps_port=990, enable_ssdp=True, upload_dir=None):
        self.state = state
        self.cert_path = Path(cert_path)
        self.key_path = Path(key_path)
        self.bind_ip = bind_ip
        self.mqtt_port = mqtt_port
        self.bind_plain_port = bind_plain_port
        self.bind_tls_port = bind_tls_port
        self.ftps_port = ftps_port
        self.enable_ssdp = enable_ssdp
        self.upload_dir = Path(upload_dir or tempfile.mkdtemp(prefix="bam-sim-uploads-"))
        self.upload_dir.mkdir(parents=True, exist_ok=True)
        self._servers = []
        self._clients = set()
        self._tasks = []
        self.actual_ports = {}

    def _ssl_context(self):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(str(self.cert_path), str(self.key_path))
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.set_ciphers("DEFAULT:AES256-GCM-SHA384:AES128-GCM-SHA256")
        return ctx

    async def _handle_mqtt(self, reader, writer):
        if self.state.offline:
            writer.close()
            return
        self._clients.add(writer)
        authed = False
        try:
            while True:
                b0, payload = await _read_mqtt_packet(reader)
                ptype = b0 >> 4
                if ptype == 1:  # CONNECT
                    user, pwd = _parse_connect_credentials(payload)
                    if user == "bblp" and pwd == self.state.access_code:
                        authed = True
                        writer.write(b"\x20\x02\x00\x00")  # CONNACK accepted
                        await writer.drain()
                    else:
                        writer.write(b"\x20\x02\x00\x04")  # CONNACK bad user/pass
                        await writer.drain()
                        break
                elif not authed:
                    break
                elif ptype == 8:  # SUBSCRIBE
                    pid = payload[:2]
                    writer.write(b"\x90\x03" + pid + b"\x00")
                    writer.write(_mqtt_publish_packet(
                        f"device/{self.state.serial}/report", self.state.build_push_status()
                    ))
                    await writer.drain()
                elif ptype == 12:  # PINGREQ
                    writer.write(b"\xd0\x00")
                    await writer.drain()
                elif ptype == 3:  # PUBLISH
                    tlen = struct.unpack("!H", payload[:2])[0]
                    idx = 2 + tlen
                    qos = (b0 >> 1) & 0x03
                    if qos > 0:
                        pid = payload[idx:idx + 2]
                        idx += 2
                        writer.write(b"\x40\x02" + pid)
                    body = payload[idx:].decode("utf-8", "replace")
                    try:
                        msg = json.loads(body)
                    except ValueError:
                        msg = {}
                    resp = self.state.handle_command(msg)
                    if resp is not None:
                        writer.write(_mqtt_publish_packet(f"device/{self.state.serial}/report", resp))
                    await writer.drain()
                elif ptype == 14:  # DISCONNECT
                    break
        except (asyncio.IncompleteReadError, ConnectionError, OSError):
            pass
        finally:
            self._clients.discard(writer)
            try:
                writer.close()
            except Exception:
                pass

    async def _handle_bind(self, reader, writer):
        try:
            hdr = await asyncio.wait_for(reader.readexactly(4), timeout=5.0)
            if hdr[:2] != b"\xa5\xa5":
                return
            total_len = struct.unpack("<H", hdr[2:4])[0]
            rest = await asyncio.wait_for(reader.readexactly(max(0, total_len - 4)), timeout=5.0)
            req = json.loads(rest[:-2].decode("utf-8", "replace"))
            seq = int((req.get("login") or {}).get("sequence_id") or 20000)
            reply = json.dumps({
                "login": {
                    "bind": "free",
                    "command": "detect",
                    "connect": "lan",
                    "dev_cap": 1,
                    "id": self.state.serial,
                    "model": self.state.model_id,
                    "name": self.state.name,
                    "sequence_id": seq,
                    "version": "01.07.00.00",
                }
            }).encode("utf-8")
            writer.write(b"\xa5\xa5" + struct.pack("<H", 4 + len(reply) + 2) + reply + b"\xa7\xa7")
            await writer.drain()
        except Exception:
            pass
        finally:
            try:
                writer.close()
            except Exception:
                pass

    async def _handle_ftps(self, reader, writer):
        """Minimal implicit-FTPS receiver accepting .gcode.3mf uploads from Bambu Studio."""
        ssl_ctx = self._ssl_context()
        data_srv = None
        data_buf = bytearray()
        data_done = asyncio.Event()
        user_ok = False
        authed = False
        try:
            writer.write(b"220 Virtual Bambu FTPS ready\r\n")
            await writer.drain()
            while True:
                line = await asyncio.wait_for(reader.readline(), timeout=30.0)
                if not line:
                    break
                text = line.decode("utf-8", "replace").strip()
                parts = text.split(" ", 1)
                cmd = parts[0].upper()
                arg = parts[1].strip() if len(parts) > 1 else ""
                if cmd == "USER":
                    user_ok = (arg == "bblp")
                    writer.write(b"331 Password required\r\n")
                elif cmd == "PASS":
                    if user_ok and arg == self.state.access_code:
                        authed = True
                        writer.write(b"230 Login successful\r\n")
                    else:
                        writer.write(b"530 Login incorrect\r\n")
                elif cmd in ("PBSZ", "PROT", "TYPE", "CWD", "NOOP"):
                    writer.write(b"200 OK\r\n")
                elif cmd == "PWD":
                    writer.write(b'257 "/" is current directory\r\n')
                elif cmd == "PASV":
                    if not authed:
                        writer.write(b"530 Not logged in\r\n")
                    else:
                        data_buf.clear()
                        data_done.clear()

                        async def _on_data(dr, dw):
                            try:
                                while True:
                                    chunk = await dr.read(65536)
                                    if not chunk:
                                        break
                                    data_buf.extend(chunk)
                            finally:
                                dw.close()
                                data_done.set()

                        data_srv = await asyncio.start_server(_on_data, self.bind_ip, 0, ssl=ssl_ctx)
                        dport = data_srv.sockets[0].getsockname()[1]
                        ip_parts = self.bind_ip.split(".")
                        p1, p2 = dport // 256, dport % 256
                        writer.write(f"227 Entering Passive Mode ({','.join(ip_parts)},{p1},{p2})\r\n".encode())
                elif cmd == "STOR":
                    if not authed or data_srv is None:
                        writer.write(b"425 Use PASV first\r\n")
                    else:
                        writer.write(b"150 Opening data connection\r\n")
                        await writer.drain()
                        await asyncio.wait_for(data_done.wait(), timeout=30.0)
                        safe_name = Path(arg).name or f"upload-{int(time.time())}.3mf"
                        out_p = self.upload_dir / safe_name
                        out_p.write_bytes(bytes(data_buf))
                        self.state.uploaded_files.append({"name": safe_name, "bytes": len(data_buf), "path": str(out_p)})
                        data_srv.close()
                        data_srv = None
                        writer.write(b"226 Transfer complete\r\n")
                elif cmd == "QUIT":
                    writer.write(b"221 Goodbye\r\n")
                    await writer.drain()
                    break
                else:
                    writer.write(b"502 Command not implemented\r\n")
                await writer.drain()
        except Exception:
            pass
        finally:
            if data_srv is not None:
                data_srv.close()
            try:
                writer.close()
            except Exception:
                pass

    def build_ssdp_notify(self):
        return (
            "NOTIFY * HTTP/1.1\r\n"
            f"Host: {SSDP_MULTICAST_ADDR}:1990\r\n"
            "Server: UPnP/1.0\r\n"
            f"Location: {self.bind_ip}\r\n"
            f"NT: {BAMBU_SEARCH_TARGET}\r\n"
            "NTS: ssdp:alive\r\n"
            f"USN: {self.state.serial}\r\n"
            "Cache-Control: max-age=1800\r\n"
            f"DevModel.bambu.com: {self.state.model_id}\r\n"
            f"DevName.bambu.com: {self.state.name}\r\n"
            "DevSignal.bambu.com: -42\r\n"
            "DevConnect.bambu.com: lan\r\n"
            "DevBind.bambu.com: free\r\n"
            "Devseclink.bambu.com: secure\r\n"
            "DevInf.bambu.com: eth0\r\n"
            "DevVersion.bambu.com: 01.07.00.00\r\n"
            "DevCap.bambu.com: 1\r\n"
            "\r\n"
        ).encode("utf-8")

    async def _ssdp_loop(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            while True:
                if not self.state.offline:
                    pkt = self.build_ssdp_notify()
                    for dst in ((self.bind_ip, SSDP_PORT), (SSDP_MULTICAST_ADDR, SSDP_PORT)):
                        try:
                            sock.sendto(pkt, dst)
                        except OSError:
                            pass
                await asyncio.sleep(3.0)
        finally:
            sock.close()

    async def broadcast_status(self):
        if self.state.offline:
            for w in list(self._clients):
                try:
                    w.close()
                except Exception:
                    pass
            return
        pkt = _mqtt_publish_packet(f"device/{self.state.serial}/report", self.state.build_push_status())
        for w in list(self._clients):
            try:
                w.write(pkt)
                await w.drain()
            except Exception:
                self._clients.discard(w)

    async def start(self):
        ssl_ctx = self._ssl_context()
        if self.mqtt_port is not None:
            s = await asyncio.start_server(self._handle_mqtt, self.bind_ip, self.mqtt_port, ssl=ssl_ctx)
            self._servers.append(s)
            self.actual_ports["mqtt"] = s.sockets[0].getsockname()[1]
        if self.bind_plain_port is not None:
            s = await asyncio.start_server(self._handle_bind, self.bind_ip, self.bind_plain_port)
            self._servers.append(s)
            self.actual_ports["bind_plain"] = s.sockets[0].getsockname()[1]
        if self.bind_tls_port is not None:
            s = await asyncio.start_server(self._handle_bind, self.bind_ip, self.bind_tls_port, ssl=ssl_ctx)
            self._servers.append(s)
            self.actual_ports["bind_tls"] = s.sockets[0].getsockname()[1]
        if self.ftps_port is not None:
            s = await asyncio.start_server(self._handle_ftps, self.bind_ip, self.ftps_port, ssl=ssl_ctx)
            self._servers.append(s)
            self.actual_ports["ftps"] = s.sockets[0].getsockname()[1]
        if self.enable_ssdp:
            self._tasks.append(asyncio.create_task(self._ssdp_loop()))

    async def stop(self):
        for t in self._tasks:
            t.cancel()
        for w in list(self._clients):
            try:
                w.close()
            except Exception:
                pass
        for s in self._servers:
            s.close()
            await s.wait_closed()
        self._servers.clear()
        self._tasks.clear()


def start_control_http(state, vp, loop, host="127.0.0.1", port=8899, cloud_status_out=None):
    """Start a threaded HTTP control & fault-injection server alongside the async printer."""

    def _sync_cloud_file():
        if not cloud_status_out:
            return
        p = Path(cloud_status_out)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(p.suffix + ".tmp")
        tmp.write_text(json.dumps(state.build_cloud_status(), indent=2), encoding="utf-8")
        os.replace(tmp, p)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def _send(self, code, obj):
            body = json.dumps(obj, indent=2).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self):
            ln = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(ln) if ln > 0 else b"{}"
            return json.loads(raw.decode("utf-8") or "{}")

        def do_GET(self):
            parsed = urllib.parse.urlsplit(self.path)
            p = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)
            if p == "/health":
                self._send(200, {"ok": True, "agent_up": True, "printer_connected": not state.offline,
                                 "pid": os.getpid(), "sim": True})
            elif p == "/state":
                self._send(200, {"ok": True, "ports": vp.actual_ports, **state.snapshot()})
            elif p in ("/cloud-status", "/api/v1/printers/1/status"):
                self._send(200, state.build_cloud_status())
            elif p == "/api/v1/queue":
                self._send(200, list(state._queue_items.values()))
            elif p == "/api/v1/smart-plugs/1/status":
                self._send(200, {"state": state.plug_state, "power_w": state.plug_power_w, "reachable": True})
            elif p in ("/camera/snapshot", "/api/v1/printers/1/camera/snapshot"):
                if state.offline:
                    self._send(404, {"ok": False, "error": "printer offline"})
                    return
                cam = (qs.get("cam") or ["liveview"])[0]
                jpg = fake_camera.render_camera_frame(state.build_cloud_status(), cam=cam)
                self.send_response(200)
                self.send_header("Content-Type", "image/jpeg")
                self.send_header("Content-Length", str(len(jpg)))
                self.send_header("X-Camera-Angle", cam)
                self.send_header("X-Camera-Timestamp", "%.3f" % time.time())
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(jpg)
            elif p in ("/camera/stream", "/api/v1/printers/1/camera/stream"):
                if state.offline:
                    self._send(404, {"ok": False, "error": "printer offline"})
                    return
                cam = (qs.get("cam") or ["liveview"])[0]
                max_frames = int((qs.get("frames") or ["0"])[0] or 0)
                fps = max(1.0, min(15.0, float((qs.get("fps") or ["5"])[0] or 5.0)))
                self.send_response(200)
                self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                sent = 0
                try:
                    while max_frames <= 0 or sent < max_frames:
                        if state.offline:
                            break
                        jpg = fake_camera.render_camera_frame(state.build_cloud_status(), cam=cam)
                        self.wfile.write(
                            b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                            + str(len(jpg)).encode() + b"\r\n\r\n" + jpg + b"\r\n"
                        )
                        self.wfile.flush()
                        sent += 1
                        if max_frames <= 0 or sent < max_frames:
                            time.sleep(1.0 / fps)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass
            elif p == "/commands":
                self._send(200, {"ok": True, "commands": state.commands})
            elif p == "/models":
                self._send(200, {"ok": True, "models": MODEL_SPECS})
            else:
                self._send(404, {"ok": False, "error": "not found"})

        def do_POST(self):
            parsed = urllib.parse.urlsplit(self.path)
            p = parsed.path
            try:
                body = self._read_json()
            except ValueError as e:
                self._send(400, {"ok": False, "error": str(e)})
                return
            if p == "/preset":
                try:
                    state.stop_print_simulation()
                    state.apply_preset(
                        model=body.get("model", state.model_key),
                        ams_preset=body.get("ams_preset"),
                        serial=body.get("serial"),
                        name=body.get("name"),
                    )
                except ValueError as e:
                    self._send(400, {"ok": False, "error": str(e)})
                    return
            elif p == "/fault":
                state.inject_fault(body)
            elif p == "/sim/start-print":
                def _on_step(_st):
                    _sync_cloud_file()
                    if loop is not None and loop.is_running():
                        asyncio.run_coroutine_threadsafe(vp.broadcast_status(), loop)
                state.start_print_simulation(
                    duration_s=float(body.get("duration_s", 30.0)),
                    steps=int(body.get("steps", 20)),
                    fail_at=body.get("fail_at"),
                    subtask=str(body.get("subtask") or "sim_multicolor.gcode.3mf"),
                    on_step=_on_step,
                )
            elif p == "/sim/step":
                state.step_simulated_print(
                    step_idx=body.get("step"),
                    total_steps=int(body.get("total_steps", 20)),
                    fail_at=body.get("fail_at"),
                    subtask=str(body.get("subtask") or state.subtask_name or "sim_multicolor.gcode.3mf"),
                )
            elif p == "/sim/stop-print":
                state.stop_print_simulation()
            elif p == "/api/v1/smart-plugs/1/turn-on":
                state.plug_state = "ON"
                state.offline = False
            elif p == "/api/v1/smart-plugs/1/turn-off":
                state.stop_print_simulation()
                state.plug_state = "OFF"
                state.offline = True
            elif p == "/api/v1/printers/1/light":
                state.chamber_light = bool(body.get("on"))
            elif p == "/api/v1/printers/1/temperature/nozzle":
                t = float(body.get("target") or 0)
                state.nozzle_target_temper = t
                if t > 0:
                    state.nozzle_temper = round(max(state.nozzle_temper, min(t, state.nozzle_temper + 35.0)), 1)
            elif p == "/api/v1/printers/1/temperature/bed":
                t = float(body.get("target") or 0)
                state.bed_target_temper = t
                if t > 0:
                    state.bed_temper = round(max(state.bed_temper, min(t, state.bed_temper + 20.0)), 1)
            elif p == "/api/v1/printers/1/print/pause":
                if state.gcode_state in ("RUNNING", "PREPARE"):
                    state.gcode_state = "PAUSE"
            elif p == "/api/v1/printers/1/print/resume":
                if state.gcode_state == "PAUSE":
                    state.gcode_state = "RUNNING"
            elif p == "/api/v1/printers/1/print/stop":
                state.stop_print_simulation()
                state.gcode_state = "IDLE"
                state.mc_percent = 0
                state.layer_num = 0
                state.nozzle_target_temper = 0.0
                state.bed_target_temper = 0.0
                state.chamber_target_temper = 0.0
            elif p == "/api/v1/queue":
                qid = state._queue_next_id
                state._queue_next_id += 1
                item = dict(body, id=qid)
                state._queue_items[qid] = item
                self._send(200, item)
                return
            elif p == "/action":
                cmd = str(body.get("cmd") or "").strip().lower()
                args = body.get("args") or {}
                dry = bool(body.get("dry_run"))
                if cmd == "print":
                    fpath = str(args.get("file") or "sim_job.gcode.3mf")
                    subtask = Path(fpath).name
                    if subtask.lower().endswith(".gcode.3mf"):
                        subtask = subtask[:-10]
                    elif subtask.lower().endswith(".3mf"):
                        subtask = subtask[:-4]
                    if not dry:
                        def _on_print_step(_st):
                            _sync_cloud_file()
                            if loop is not None and loop.is_running():
                                asyncio.run_coroutine_threadsafe(vp.broadcast_status(), loop)
                        state.step_simulated_print(step_idx=0, total_steps=24, subtask=subtask)
                        state.start_print_simulation(
                            duration_s=48.0, steps=24, subtask=subtask, on_step=_on_print_step,
                        )
                    _sync_cloud_file()
                    self._send(200, {
                        "ok": True, "sent": not dry, "dry_run": dry,
                        "state": "PREPARE" if not dry else state.gcode_state,
                        "job": subtask, "layers": 48, "cloud_verified": True, "sim": True,
                    })
                    return
                if cmd == "speed":
                    lvl_map = {"silent": (1, 50), "standard": (2, 100), "sport": (3, 124), "ludicrous": (4, 166)}
                    lvl, pct = lvl_map.get(str(args.get("level") or "standard").lower(), (2, 100))
                    if not dry:
                        state.spd_lvl = lvl
                        state.spd_mag = pct
                    self._send(200, {"ok": True, "level": lvl, "pct": pct})
                    return
                if cmd == "ams-set":
                    raw_slot = str(args.get("slot") or "A1").strip().upper()
                    col = str(args.get("colour") or args.get("color") or "").lstrip("#").upper()[:6]
                    preset_nm = args.get("preset")
                    if not dry:
                        for u in state.ams_units:
                            uid = int(u.get("id") or 0)
                            for tr in u.get("tray") or []:
                                tid = int(tr.get("id") or 0)
                                lbl = ("HT%d" % (uid - 127)) if uid >= 128 else (
                                    ("A%d" % (tid + 1)) if uid in (32, 33) else ("%s%d" % (chr(ord("A") + uid), tid + 1))
                                )
                                if lbl == raw_slot:
                                    if col and len(col) == 6:
                                        tr["tray_color"] = col + "FF"
                                    if preset_nm:
                                        tr["tray_sub_brands"] = str(preset_nm)
                    _sync_cloud_file()
                    self._send(200, {"ok": True, "slot": raw_slot, "dry_run": dry})
                    return
                if cmd == "light":
                    if not dry:
                        state.chamber_light = bool(args.get("on"))
                    self._send(200, {"ok": True, "on": state.chamber_light})
                    return
                if cmd == "temp":
                    if not dry:
                        if args.get("which") == "bed":
                            state.bed_target_temper = float(args.get("c") or 0)
                        else:
                            state.nozzle_target_temper = float(args.get("c") or 0)
                    self._send(200, {"ok": True})
                    return
                if cmd in ("pause", "resume", "stop"):
                    if not dry:
                        if cmd == "pause" and state.gcode_state in ("RUNNING", "PREPARE"):
                            state.gcode_state = "PAUSE"
                        elif cmd == "resume" and state.gcode_state == "PAUSE":
                            state.gcode_state = "RUNNING"
                        elif cmd == "stop":
                            state.stop_print_simulation()
                            state.gcode_state = "IDLE"
                            state.mc_percent = 0
                            state.layer_num = 0
                    self._send(200, {"ok": True, "state": state.gcode_state})
                    return
                self._send(200, {"ok": True, "cmd": cmd, "dry_run": dry})
                return
            elif p == "/reset":
                state.stop_print_simulation()
                state.commands.clear()
                state.apply_preset(model=state.model_key, ams_preset=state.ams_preset,
                                   serial=state.serial, name=state.name)
            else:
                self._send(404, {"ok": False, "error": "not found"})
                return
            _sync_cloud_file()
            if loop is not None and loop.is_running():
                asyncio.run_coroutine_threadsafe(vp.broadcast_status(), loop)
            self._send(200, {"ok": True, **state.snapshot()})

        def do_DELETE(self):
            parsed = urllib.parse.urlsplit(self.path)
            p = parsed.path
            if p.startswith("/api/v1/queue/"):
                raw_id = p[len("/api/v1/queue/"):]
                try:
                    qid = int(raw_id)
                except ValueError:
                    qid = None
                state._queue_items.pop(qid, None)
                self._send(200, {"ok": True, "deleted": qid})
                return
            self._send(404, {"ok": False, "error": "not found"})

    _sync_cloud_file()
    srv = ThreadingHTTPServer((host, port), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv


def main():
    ap = argparse.ArgumentParser(description="Run a Virtual Bambu Lab LAN Printer simulator.")
    ap.add_argument("--model", default="P1S", choices=sorted(MODEL_SPECS), help="Printer model to emulate")
    ap.add_argument("--ams", default=None,
                    choices=["none", "ams_1", "ams_lite", "ams_2pro", "ams_2", "ams_4",
                             "ams_2pro_ht", "ams_3p", "ams_3h", "mixed_h3c_ht"],
                    help="AMS topology preset (defaults to model's native AMS)")
    ap.add_argument("--serial", default=None, help="Simulated serial number")
    ap.add_argument("--name", default=None, help="Advertised display name")
    ap.add_argument("--access-code", default="12345678", help="LAN access code (default 12345678)")
    ap.add_argument("--bind-ip", default="127.0.0.1", help="IP to bind services on")
    ap.add_argument("--mqtt-port", type=int, default=8883)
    ap.add_argument("--bind-plain-port", type=int, default=3000)
    ap.add_argument("--bind-tls-port", type=int, default=3002)
    ap.add_argument("--ftps-port", type=int, default=990)
    ap.add_argument("--ctl-port", type=int, default=8899, help="HTTP control & fault-injection port")
    ap.add_argument("--cert-dir", default=os.path.expanduser("~/.bam-agent/sim-certs"))
    ap.add_argument("--no-ssdp", action="store_true", help="Disable SSDP announcements")
    ap.add_argument("--cloud-status-out", default=None, help="Optional path to mirror bam-agent cloud-status.json")
    a = ap.parse_args()

    state = VirtualPrinterState(model=a.model, ams_preset=a.ams, serial=a.serial, name=a.name,
                                access_code=a.access_code)
    ca_crt, pr_crt, pr_key = ensure_sim_certs(a.cert_dir, state.serial, san_ips=(a.bind_ip,))

    async def _run():
        vp = VirtualBambuPrinter(
            state, pr_crt, pr_key, bind_ip=a.bind_ip,
            mqtt_port=a.mqtt_port, bind_plain_port=a.bind_plain_port,
            bind_tls_port=a.bind_tls_port, ftps_port=a.ftps_port,
            enable_ssdp=not a.no_ssdp,
        )
        await vp.start()
        ctl = start_control_http(state, vp, asyncio.get_running_loop(),
                                 host=a.bind_ip, port=a.ctl_port, cloud_status_out=a.cloud_status_out)
        print(json.dumps({
            "ready": True, "model": state.model_key, "model_id": state.model_id,
            "serial": state.serial, "ams_preset": state.ams_preset,
            "access_code": state.access_code, "ca_cert": str(ca_crt),
            "ports": vp.actual_ports, "ctl_url": f"http://{a.bind_ip}:{ctl.server_address[1]}",
        }), flush=True)
        try:
            await asyncio.Event().wait()
        finally:
            ctl.shutdown()
            await vp.stop()

    try:
        asyncio.run(_run())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
