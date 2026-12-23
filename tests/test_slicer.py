"""Unit tests for gui/slicer.py (headless Bambu Studio CLI wrapper). No GUI or printer needed."""
import json
import os
import sys
import zipfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "gui"))
import slicer  # noqa: E402


def _make_3mf(path, plates, sliced=(), with_objects=True):
    cfg = "<config>" + "".join(
        '<plate><metadata key="plater_id" value="%d"/><metadata key="plater_name" value="%s"/>%s</plate>'
        % (
            k, v,
            '<model_instance><metadata key="object_id" value="%d"/><metadata key="instance_id" value="0"/></model_instance>' % k
            if with_objects else "",
        )
        for k, v in plates.items()
    ) + "</config>"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("Metadata/model_settings.config", cfg)
        if with_objects:
            z.writestr("3D/Objects/object_1.model", "<model/>")
        for pid, layers in sliced:
            z.writestr("Metadata/plate_%d.gcode" % pid, "; total layer number: %d\nG28\n" % layers)


def test_plate_names_sliced_plates_and_min_save(tmp_path):
    p_full = tmp_path / "full.gcode.3mf"
    _make_3mf(p_full, {1: "Lid", 2: "Base"}, sliced=[(1, 28)], with_objects=True)
    assert slicer.plate_names(str(p_full)) == {1: "Lid", 2: "Base"}
    assert slicer.sliced_plates(str(p_full)) == {1: 28}
    assert slicer.is_min_save(str(p_full)) is False

    p_min = tmp_path / "min.gcode.3mf"
    _make_3mf(p_min, {1: "Lid", 2: "Base"}, sliced=[(2, 159)], with_objects=False)
    assert slicer.is_min_save(str(p_min)) is True
    assert slicer.sliced_plates(str(p_min)) == {2: 159}


def test_slice_file_validates_plates_and_parses_result(tmp_path, monkeypatch):
    src = tmp_path / "multi.3mf"
    _make_3mf(src, {1: "One", 2: "Two"}, with_objects=True)

    # Multi-plate without --plate -> exit 64
    monkeypatch.setattr(slicer, "BINARY", sys.executable)
    try:
        slicer.slice_file(str(src))
        raise AssertionError("expected GuiError for missing --plate")
    except slicer.SlicerError as e:
        assert e.exit_code == 64

    # Invalid plate -> exit 64
    try:
        slicer.slice_file(str(src), plate=9)
        raise AssertionError("expected GuiError for invalid plate")
    except slicer.SlicerError as e:
        assert e.exit_code == 64

    # Mock CLI subprocess (Popen) writing result.json and min-save .gcode.3mf
    seen_cmd = []

    class _FakePopen:
        def __init__(self, cmd, stdout=None, stderr=None, **kw):
            seen_cmd[:] = cmd
            odir = cmd[cmd.index("--outputdir") + 1]
            oname = cmd[cmd.index("--export-3mf") + 1]
            _make_3mf(os.path.join(odir, oname), {1: "One", 2: "Two"}, sliced=[(2, 42)], with_objects=False)
            with open(os.path.join(odir, "result.json"), "w") as f:
                json.dump({
                    "return_code": 0, "error_string": "Success.", "layer_height": 0.2,
                    "sliced_plates": [{
                        "id": 2, "total_predication": 605.0, "warning_message": "",
                        "filaments": [{"id": 1, "filament_id": "GFA00", "total_used_g": 12.345}],
                        "objects": [{"id": 3, "name": "gear", "bbox": {"width": 10}}],
                    }],
                }, f)
            self._rc = 0

        def poll(self):
            return self._rc

    monkeypatch.setattr(slicer.subprocess, "Popen", _FakePopen)
    monkeypatch.setattr(slicer.subprocess, "run", lambda *a, **kw: None)
    out = tmp_path / "out.gcode.3mf"
    r = slicer.slice_file(str(src), plate=2, out_path=str(out), timelapse=True, skip_objects=[3, 5])
    assert "--slice" in seen_cmd and "2" in seen_cmd and "--min-save" in seen_cmd
    assert "--enable-timelapse" in seen_cmd and "--skip-objects" in seen_cmd and "3,5" in seen_cmd
    assert r["plate"] == 2 and r["plate_name"] == "Two" and r["layers"] == 42
    assert r["estimated_time"] == "10m5s" and r["filaments"][0]["used_g"] == 12.35
    assert r["objects"][0]["name"] == "gear" and r["temp_dir"] is None
