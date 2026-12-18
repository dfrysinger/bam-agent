"""Unit tests for bin/daily-selftest (repair prompt, version tracking, notify payload). No app or network."""
import importlib.machinery
import importlib.util
import os
import plistlib

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "bin", "daily-selftest")

_loader = importlib.machinery.SourceFileLoader("daily_selftest", SCRIPT)
_spec = importlib.util.spec_from_loader("daily_selftest", _loader)
ds = importlib.util.module_from_spec(_spec)
_loader.exec_module(ds)


def test_studio_version_reads_plist_and_handles_missing(tmp_path):
    p = tmp_path / "Info.plist"
    with open(p, "wb") as f:
        plistlib.dump({"CFBundleShortVersionString": "02.09.02.65"}, f)
    assert ds.studio_version(str(p)) == "02.09.02.65"
    assert ds.studio_version(str(tmp_path / "nope.plist")) == "missing"


def test_build_repair_prompt_includes_version_evidence_and_instructions():
    rep = {
        "timestamp": "2026-12-18T09:00:00-0700",
        "studio_version": "02.10.00.01",
        "previous_studio_version": "02.09.02.65",
        "version_changed": True,
        "theme": "light",
        "token_days_left": 82.4,
        "failures": [
            {"name": "selftest:light (dry)", "detail": "exit 3: Lamp not found",
             "evidence": "/tmp/ev/20261218-light-dry", "report": "/tmp/ev/selftest.json"},
        ],
    }
    md = ds.build_repair_prompt(rep)
    assert "02.10.00.01" in md and "02.09.02.65" in md and "changed: `True`" in md
    assert "/tmp/ev/20261218-light-dry/SUMMARY.md" in md
    assert "selftest:light (dry)" in md
    assert "tests/screens/" in md


def test_notify_failure_calls_persistent_and_mobile(monkeypatch):
    calls = []
    monkeypatch.setattr(ds, "ha_call", lambda svc, payload, **kw: calls.append((svc, payload)) or (True, "HTTP 200"))
    rep = {
        "studio_version": "02.10.00.01",
        "previous_studio_version": "02.09.02.65",
        "version_changed": True,
        "theme": "dark",
        "failures": [{"name": "test_screens", "detail": "1 failed"}],
    }
    res = ds.notify_failure(rep, "/tmp/repair-prompt.md", notify_service="mobile_app_phone")
    assert set(res) == {"persistent_notification", "notify/mobile_app_phone"}
    assert calls[0][0] == "persistent_notification/create"
    assert calls[0][1]["notification_id"] == ds.NOTIF_ID
    assert "02.09.02.65 -> 02.10.00.01" in calls[0][1]["title"]
    assert calls[1][0] == "notify/mobile_app_phone"
