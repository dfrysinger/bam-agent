"""Evidence bundles without the app: run with  ~/venvs/bsgui/bin/python tests/test_evidence.py"""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "gui"))
from PIL import Image  # noqa: E402

import bsapp  # noqa: E402
import evidence  # noqa: E402

evidence.ROOT = tempfile.mkdtemp(prefix="evidence-test-")
bsapp.app_pid = lambda: None          # never touch the real app from tests


def load(run_dir):
    with open(os.path.join(run_dir, "evidence.json")) as f:
        return json.load(f), open(os.path.join(run_dir, "SUMMARY.md")).read()


def test_success_bundle_records_claim_checks_and_annotated_shot():
    im = Image.new("RGB", (600, 400), (40, 40, 40))
    with evidence.run("light", {"on": True}, False) as ev:
        evidence.step("clicked lamp", x=10, y=20)
        assert evidence.expect(True, "lamp icon turned on", expected="on", observed="on", im=im, box=(5, 5, 50, 50),
                               click=(20, 20))
        evidence.claim("lamp is on", light=True)
    d, md = load(ev.dir)
    assert d["status"] == "ok" and d["claim"] == "lamp is on" and d["readback"] == {"light": True}
    assert d["checks"][0]["pass"] and d["checks"][0]["where"].startswith("tests/test_evidence.py:")
    assert d["checks"][0]["shot"] and os.path.isfile(os.path.join(ev.dir, d["checks"][0]["shot"]))
    assert d["trace"][0]["step"] == "clicked lamp" and d["trace"][0]["x"] == 10
    assert "**Claim:** lamp is on" in md and "PASS lamp icon turned on" in md


def test_failed_expect_raises_and_bundle_names_the_assumption_and_location():
    im = Image.new("RGB", (600, 400))
    try:
        with evidence.run("print", {"plate": 9}, True) as ev:
            evidence.expect(False, "outline moved to the clicked thumbnail", expected="y 600..700",
                            observed="y 200..300", im=im, box=(1, 1, 9, 9))
        raise AssertionError("expect(False) did not raise")
    except bsapp.GuiError as e:
        assert e.exit_code == 6 and "outline moved" in str(e)
    d, md = load(ev.dir)
    assert d["status"] == "error"
    assert d["error"]["failed_assumption"] == "outline moved to the clicked thumbnail"
    assert d["error"]["where"].startswith("tests/test_evidence.py:")
    assert "**FAIL** outline moved" in md and "failed assumption" in md


def test_soft_expect_records_without_raising():
    with evidence.run("x", {}, True) as ev:
        assert evidence.expect(False, "first click ignored", soft=True) is False
        evidence.expect(True, "second click took")
    d, _ = load(ev.dir)
    assert [c["pass"] for c in d["checks"]] == [False, True] and d["status"] == "ok"


def test_calls_outside_a_run_only_enforce():
    evidence.step("nothing recorded")
    evidence.claim("nothing recorded")
    assert evidence.expect(True, "fine") is True
    try:
        evidence.expect(False, "still enforced")
        raise AssertionError("did not raise")
    except bsapp.GuiError:
        pass


def test_prune_keeps_at_most_keep_max():
    old = evidence.KEEP_MAX
    evidence.KEEP_MAX = 2
    try:
        for i in range(4):
            os.makedirs(os.path.join(evidence.ROOT, "20000101-00000%d-x" % i), exist_ok=True)
        evidence.prune()
        assert len(os.listdir(evidence.ROOT)) <= 2
    finally:
        evidence.KEEP_MAX = old


if __name__ == "__main__":
    fails = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print("PASS", name)
            except Exception as e:
                fails += 1
                print("FAIL", name, type(e).__name__, e)
    sys.exit(1 if fails else 0)
