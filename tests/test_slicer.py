"""Unit tests for gui/slicer.py (headless Bambu Studio CLI wrapper). No GUI or printer needed."""
import json
import os
import sys
import zipfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "gui"))
import slicer  # noqa: E402


def _make_3mf(path, plates, sliced=(), with_objects=True, project_settings=None, include_model=True):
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
        if include_model:
            z.writestr("3D/3dmodel.model", "<model/>")
        z.writestr("Metadata/model_settings.config", cfg)
        if project_settings is not None:
            z.writestr("Metadata/project_settings.config", json.dumps(project_settings))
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
    # Scratch CLI files must stay in per-call TemporaryDirectory and never pollute out_path's directory
    assert out.is_file()
    for scratch in ("result.json", "cli_stdout.log", "cli_stderr.log", "_cli_sanitized_input.3mf"):
        assert not (tmp_path / scratch).exists(), f"unexpected scratch file left behind: {scratch}"

    # Explicit missing load_settings or load_filaments must fail closed with exit_code=64
    for kw in ({"load_settings": [str(tmp_path / "missing_settings.json")]},
               {"load_filaments": [str(tmp_path / "missing_filament.json")]}):
        try:
            slicer.slice_file(str(src), plate=2, out_path=str(out), **kw)
            raise AssertionError("expected SlicerError for missing preset path")
        except slicer.SlicerError as e:
            assert e.exit_code == 64


def test_prepare_3mf_for_cli_rejects_non_canonical_bed_type_and_unsafe_zip(tmp_path):
    work_dir = tmp_path / "work"
    work_dir.mkdir()

    # 1. Non-canonical UI bed-type label must fail closed with exit_code=64
    bad_bed = tmp_path / "bad_bed.3mf"
    _make_3mf(
        bad_bed,
        {1: "Plate 1"},
        project_settings={"curr_bed_type": "Smooth PEI Plate / High Temp Plate"},
    )
    try:
        slicer.prepare_3mf_for_cli(str(bad_bed), 1, str(work_dir))
        raise AssertionError("expected SlicerError for non-canonical curr_bed_type")
    except slicer.SlicerError as e:
        assert e.exit_code == 64
        assert "Smooth PEI Plate / High Temp Plate" in str(e)

    # 2. Non-canonical expected_bed_type must also fail closed with exit_code=64
    good_bed = tmp_path / "good_bed.3mf"
    _make_3mf(
        good_bed,
        {1: "Plate 1"},
        project_settings={"curr_bed_type": "High Temp Plate"},
    )
    try:
        slicer.prepare_3mf_for_cli(str(good_bed), 1, str(work_dir), expected_bed_type="Smooth PEI Plate / High Temp Plate")
        raise AssertionError("expected SlicerError for non-canonical expected_bed_type")
    except slicer.SlicerError as e:
        assert e.exit_code == 64

    # 3. Missing 3D/3dmodel.model fails closed via archive validator
    bad_zip = tmp_path / "missing_model.3mf"
    _make_3mf(bad_zip, {1: "Plate 1"}, include_model=False)
    try:
        slicer.prepare_3mf_for_cli(str(bad_zip), 1, str(work_dir))
        raise AssertionError("expected SlicerError for missing 3D/3dmodel.model")
    except slicer.SlicerError as e:
        assert e.exit_code == 64

    # 4. Canonical bed type passes gateway cleanly
    prep = slicer.prepare_3mf_for_cli(str(good_bed), 1, str(work_dir), expected_bed_type="High Temp Plate")
    assert prep["cli_plate"] == 1
    assert os.path.isfile(prep["input_path"])


def test_verify_sliced_bed_type_catches_mismatch_and_passes_match(tmp_path, monkeypatch):
    bad_gcode = tmp_path / "cool_fallback.gcode.3mf"
    with zipfile.ZipFile(bad_gcode, "w") as z:
        z.writestr("Metadata/plate_1.gcode", "M140 S35 ;set bed temp\n; curr_bed_type = Cool Plate\n")

    try:
        slicer.verify_sliced_bed_type(str(bad_gcode), "High Temp Plate")
        raise AssertionError("expected SlicerError for emitted Cool Plate vs High Temp Plate")
    except slicer.SlicerError as e:
        assert e.exit_code == 6
        assert "Cool Plate" in str(e) and "High Temp Plate" in str(e)

    good_gcode = tmp_path / "high_temp.gcode.3mf"
    with zipfile.ZipFile(good_gcode, "w") as z:
        z.writestr("Metadata/plate_1.gcode", "M140 S65 ;set bed temp\n; curr_bed_type = High Temp Plate\n")

    bed, temp = slicer.verify_sliced_bed_type(str(good_gcode), "High Temp Plate")
    assert bed == "High Temp Plate"
    assert temp == 65

    # End-to-end inside slice_file(..., expected_bed_type="High Temp Plate")
    src = tmp_path / "plate.3mf"
    _make_3mf(src, {1: "Plate 1"}, project_settings={"curr_bed_type": "High Temp Plate"})
    monkeypatch.setattr(slicer, "BINARY", sys.executable)
    monkeypatch.setattr(slicer.subprocess, "run", lambda *a, **kw: None)

    emitted_bed = {"val": "Cool Plate", "temp": 35}

    class _BedPopen:
        def __init__(self, cmd, stdout=None, stderr=None, **kw):
            odir = cmd[cmd.index("--outputdir") + 1]
            oname = cmd[cmd.index("--export-3mf") + 1]
            with zipfile.ZipFile(os.path.join(odir, oname), "w") as z:
                z.writestr(
                    "Metadata/plate_1.gcode",
                    "; total layer number: 12\nM140 S%d\n; curr_bed_type = %s\n"
                    % (emitted_bed["temp"], emitted_bed["val"]),
                )
            with open(os.path.join(odir, "result.json"), "w") as f:
                json.dump({"return_code": 0, "sliced_plates": [{"id": 1, "total_predication": 120.0}]}, f)

        def poll(self):
            return 0

    monkeypatch.setattr(slicer.subprocess, "Popen", _BedPopen)
    out_fail = tmp_path / "out_fail.gcode.3mf"
    try:
        slicer.slice_file(str(src), plate=1, out_path=str(out_fail), expected_bed_type="High Temp Plate")
        raise AssertionError("expected SlicerError when CLI emits Cool Plate")
    except slicer.SlicerError as e:
        assert e.exit_code == 6
    assert not out_fail.exists(), "mismatched gcode.3mf must never be written to out_path"

    emitted_bed.update({"val": "High Temp Plate", "temp": 65})
    out_ok = tmp_path / "out_ok.gcode.3mf"
    res = slicer.slice_file(str(src), plate=1, out_path=str(out_ok), expected_bed_type="High Temp Plate")
    assert res["layers"] == 12
    assert out_ok.is_file()

    # Valid canonical BambuStudio CLI bed types outside the 4-entry UI picker (e.g. Cool Plate)
    # must pass prepare_3mf_for_cli while non-canonical UI labels remain rejected.
    cool_src = tmp_path / "cool_plate.3mf"
    _make_3mf(cool_src, {1: "Plate 1"}, project_settings={"curr_bed_type": "Cool Plate"})
    prep_dir = tmp_path / "prep_cool"
    prep_dir.mkdir()
    prep = slicer.prepare_3mf_for_cli(str(cool_src), 1, str(prep_dir), expected_bed_type="Cool Plate")
    assert prep["cli_plate"] == 1


def test_verify_sliced_bed_type_fails_closed_when_missing(tmp_path):
    """Missing/unreadable `; curr_bed_type =` comment must fail closed with exit_code=6."""
    no_bed_gcode = tmp_path / "missing_bed.gcode.3mf"
    with zipfile.ZipFile(no_bed_gcode, "w") as z:
        z.writestr("Metadata/plate_1.gcode", "; total layer number: 5\nM140 S65\nG28\n")
    try:
        slicer.verify_sliced_bed_type(str(no_bed_gcode), "High Temp Plate", plate_num=1)
        raise AssertionError("expected SlicerError when curr_bed_type comment is missing")
    except slicer.SlicerError as e:
        assert e.exit_code == 6


def test_slice_file_validates_3mf_zip_before_plate_names(tmp_path, monkeypatch):
    """slice_file() must reject unsafe .3mf ZIPs BEFORE reading plate_names()."""
    fake_bin = tmp_path / "BambuStudio"
    fake_bin.write_text("#!/bin/sh\nexit 0\n")
    monkeypatch.setattr(slicer, "BINARY", str(fake_bin))

    evil = tmp_path / "evil_slice.3mf"
    with zipfile.ZipFile(evil, "w") as z:
        z.writestr("3D/3dmodel.model", "<model/>")
        z.writestr("../escape.txt", "boom")

    called = {"plate_names": False}

    def _boom_plate_names(path):
        called["plate_names"] = True
        return {1: "Plate 1"}

    monkeypatch.setattr(slicer, "plate_names", _boom_plate_names)
    try:
        slicer.slice_file(str(evil), plate=1, out_path=str(tmp_path / "out.gcode.3mf"))
        raise AssertionError("expected SlicerError on unsafe .3mf archive")
    except slicer.SlicerError as e:
        assert e.exit_code == 64
    assert not called["plate_names"], "plate_names() must not run before ZIP safety validation"


def test_promotion_preserves_complete_embedded_presets_without_bambu_header(tmp_path):
    """When a .3mf already has complete machine+filament presets and only lacks BambuStudio:3mfVersion,
    promotion must inject the header without overwriting embedded project_settings.config."""
    src = tmp_path / "complete_no_hdr.3mf"
    embedded_cfg = {
        "printer_settings_id": "Custom P1S Tuned",
        "nozzle_diameter": ["0.4"],
        "filament_settings_id": ["My Tuned ASA"],
        "curr_bed_type": "High Temp Plate",
        "wall_loops": "4",
    }
    _make_3mf(src, {1: "Plate 1"}, project_settings=embedded_cfg)
    work = tmp_path / "work"
    work.mkdir()
    promo_path, _, _, _ = slicer._default_cli_presets_for_unconfigured_3mf(str(src), str(work))
    with zipfile.ZipFile(promo_path, "r") as z:
        cfg_after = json.loads(z.read("Metadata/project_settings.config").decode("utf-8"))
        xml_after = z.read("3D/3dmodel.model").decode("utf-8")
    assert cfg_after["printer_settings_id"] == "Custom P1S Tuned"
    assert cfg_after["wall_loops"] == "4"
    if promo_path != str(src):
        assert "BambuStudio:3mfVersion" in xml_after


def test_bsapp_filter_gui_pids_excludes_cli_slicer_invocations():
    import bsapp

    exe = "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio"
    ps_sample = "\n".join([
        f"  101 {exe} --slice 1 --outputdir /tmp/work --export-3mf out.gcode.3mf /tmp/in.3mf",
        f"  102 {exe} --info /tmp/in.3mf",
        f"  103 {exe} --arrange 1 --outputdir=/tmp/work /tmp/in.3mf",
        f"  104 {exe} --export-slicedata /tmp/out /tmp/in.3mf",
        f"  205 {exe} -psn_0_123456",
        f"  206 {exe}",
        "  307 /Applications/BambuStudio.app/Contents/MacOS/BambuStudioHelper --type=renderer",
    ])
    assert bsapp._filter_gui_pids(ps_sample, exe) == [205, 206]
    # When only CLI slicer processes are running, GUI PID list is empty
    cli_only = f"  999 {exe} --slice 2 --export-3mf plate.gcode.3mf model.3mf\n"
    assert bsapp._filter_gui_pids(cli_only, exe) == []
