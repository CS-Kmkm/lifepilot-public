from __future__ import annotations

import json
import shutil

import pytest

from lpeval import cache, cli, registry


def test_committed_registry_is_valid():
    ids = [entry["id"] for entry in registry.load()]
    assert ids == ["atus-2025", "jawildtext-receipt-kie", "massive-ja-jp", "happydb"]


@pytest.mark.parametrize("mutate, message", [
    (lambda r: r["datasets"][1]["source"].pop("revision"), "pin a revision"),
    (lambda r: r["datasets"][3]["usage"].update(allowed=True), "without a verified license"),
    (lambda r: r["datasets"].append(dict(r["datasets"][0])), "duplicate"),
    (lambda r: r["datasets"][0].pop("label_provenance"), "missing label_provenance"),
    (lambda r: r["datasets"][0].update(data_kind="real"), "unknown data_kind"),
])
def test_registry_rejects_unsafe_entries(mutate, message):
    raw = json.loads(registry.REGISTRY_PATH.read_text(encoding="utf-8"))
    mutate(raw)
    with pytest.raises(registry.RegistryError, match=message):
        registry.validate(raw)


def test_committed_atus_hashes_are_enforced(tmp_path):
    spec = registry.find(registry.load(), "atus-2025")
    assert all(len(file_spec["sha256"]) == 64 for file_spec in spec["source"]["files"])
    file_spec = spec["source"]["files"][0]
    local = cache.raw_dir(spec["id"], tmp_path) / file_spec["name"]
    local.parent.mkdir(parents=True)
    local.write_bytes(b"another release")
    with pytest.raises(cache.AcquisitionError) as error:
        cache.acquire(spec, file_spec, offline=True, root=tmp_path)
    assert error.value.kind == "checksum" and "registry" in str(error.value)


def test_blocked_dataset_is_never_fetched(entry, tmp_path):
    with pytest.raises(cache.AcquisitionError) as error:
        cache.acquire(entry("happydb"), entry("happydb")["source"]["files"][0], offline=False, root=tmp_path)
    assert error.value.kind == "blocked"


def test_offline_missing_file_names_the_path(entry, tmp_path):
    spec = entry("massive-ja-jp")
    with pytest.raises(cache.AcquisitionError) as error:
        cache.acquire(spec, spec["source"]["files"][0], offline=True, root=tmp_path)
    assert error.value.kind == "offline" and "ja-JP" in str(error.value)


def test_registry_hash_mismatch_is_an_error_and_quarantined(entry, tmp_path, monkeypatch):
    spec = entry("massive-ja-jp")
    file_spec = spec["source"]["files"][0]
    def fake_download(source, s, target):
        path = target / s["name"]
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"tampered")
        return path
    monkeypatch.setattr(cache, "_hf_download", fake_download)
    with pytest.raises(cache.AcquisitionError) as error:
        cache.acquire(spec, file_spec, offline=False, root=tmp_path)
    assert error.value.kind == "checksum"
    local = cache.raw_dir(spec["id"], tmp_path) / file_spec["name"]
    assert not local.exists() and local.with_name(local.name + ".rejected").exists()


def test_unhashed_files_pin_provisionally_until_converted_then_refuse_changes(entry, tmp_path):
    spec = entry("atus-2025")
    file_spec = spec["source"]["files"][0]
    local = cache.raw_dir(spec["id"], tmp_path) / file_spec["name"]
    local.parent.mkdir(parents=True)
    local.write_bytes(b"wrong file placed first")
    cache.acquire(spec, file_spec, offline=True, root=tmp_path)
    assert cache.read_manifest(spec["id"], tmp_path)["files"][file_spec["name"]]["pinned_by"] == "provisional"
    # A provisional pin (never converted) may be replaced; the earlier hash stays in the history.
    local.write_bytes(b"the right file")
    cache.acquire(spec, file_spec, offline=True, root=tmp_path)
    pinned = cache.read_manifest(spec["id"], tmp_path)["files"][file_spec["name"]]
    assert pinned["sha256"] == cache.sha256_file(local) and len(pinned["history"]) == 1
    cache.confirm(spec["id"], [file_spec["name"]], tmp_path)
    local.write_bytes(b"a later change")
    with pytest.raises(cache.AcquisitionError) as error:
        cache.acquire(spec, file_spec, offline=True, root=tmp_path)
    assert error.value.kind == "checksum" and "refusing to replace" in str(error.value) and "manifest.json" in str(error.value)


def test_refused_download_explains_manual_placement(entry, tmp_path, monkeypatch):
    def refuse(url, target, timeout=60.0):
        raise cache.AcquisitionError("refused", f"{url}: HTTP 403")
    monkeypatch.setattr(cache, "_download", refuse)
    spec = entry("atus-2025")
    with pytest.raises(cache.AcquisitionError) as error:
        cache.acquire(spec, spec["source"]["files"][0], offline=False, root=tmp_path)
    assert error.value.kind == "refused"
    assert "place them in" in str(error.value) and "atusact-2025.zip" in str(error.value)


def _place(entries, dataset_id, files, root, *, pin=True):
    spec = registry.find(entries, dataset_id)
    # The look-alike fixtures contain deliberately broken rows; real data keeps the registry/default threshold.
    spec["adapter"]["max_failure_ratio"] = 0.5
    for file_spec in spec["source"]["files"]:
        target = cache.raw_dir(dataset_id, root) / file_spec["name"]
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(files[file_spec["name"]], target)
        if pin:
            file_spec["sha256"] = cache.sha256_file(target)
    return spec


def test_cli_offline_all_then_tamper(entries, massive_files, tmp_path, monkeypatch, capsys):
    _place(entries, "massive-ja-jp", massive_files, tmp_path)
    monkeypatch.setattr(registry, "load", lambda path=None: entries)
    report_path = tmp_path / "report.json"
    assert cli.main(["datasets", "all", "--dataset", "massive-ja-jp", "--offline", "--data-dir", str(tmp_path), "--report", str(report_path)]) == 0
    result = json.loads(report_path.read_text(encoding="utf-8"))["results"][0]
    assert result["status"] == "ok" and result["counts"]["records"] == 4 and result["failure_count"] == 1 and result["unsupported_label_total"] == 2
    manifest = json.loads((tmp_path / "converted" / "massive-ja-jp" / "v1" / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["license"] == "CC-BY-4.0" and manifest["usage"]["external_inference"] == "not-approved"
    # Re-running offline reproduces the same converted bytes.
    assert cli.main(["datasets", "convert", "--dataset", "massive-ja-jp", "--offline", "--data-dir", str(tmp_path)]) == 0
    again = json.loads((tmp_path / "converted" / "massive-ja-jp" / "v1" / "manifest.json").read_text(encoding="utf-8"))
    assert again["sample_sha256"] == manifest["sample_sha256"]
    sample = tmp_path / "converted" / "massive-ja-jp" / "v1" / "sample.jsonl"
    sample.write_text(sample.read_text(encoding="utf-8") + "{}\n", encoding="utf-8")
    capsys.readouterr()
    assert cli.main(["datasets", "verify", "--dataset", "massive-ja-jp", "--data-dir", str(tmp_path)]) == 1
    assert "sample.jsonl changed" in capsys.readouterr().out


def test_cli_reports_blocked_and_failed_without_pretending(entries, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(registry, "load", lambda path=None: entries)
    code = cli.main(["datasets", "all", "--dataset", "happydb", "--dataset", "atus-2025", "--offline", "--data-dir", str(tmp_path)])
    results = {result["dataset"]: result for result in json.loads(capsys.readouterr().out)["results"]}
    assert code == 1
    assert results["happydb"]["status"] == "blocked"
    assert results["atus-2025"]["status"] == "failed" and results["atus-2025"]["kind"] == "offline" and results["atus-2025"]["real_data_evaluated"] is False


def test_cli_reports_a_bad_placed_file_as_failed_conversion(entries, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(registry, "load", lambda path=None: entries)
    for name in ("atusact-2025.zip", "atusresp-2025.zip"):
        target = cache.raw_dir("atus-2025", tmp_path) / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("<html>not a zip</html>", encoding="utf-8")
    report = tmp_path / "report.json"
    assert cli.main(["datasets", "all", "--dataset", "atus-2025", "--offline", "--data-dir", str(tmp_path), "--report", str(report)]) == 1
    result = json.loads(report.read_text(encoding="utf-8"))["results"][0]
    assert result["status"] == "failed" and result["kind"] == "convert" and "BadZipFile" in result["error"] and result["real_data_evaluated"] is False
    assert cache.read_manifest("atus-2025", tmp_path)["files"]["atusact-2025.zip"]["pinned_by"] == "provisional", "a file that never converted is not confirmed"


def test_cli_fails_a_conversion_whose_rows_all_fail_and_keeps_the_pin_provisional(entries, tmp_path, monkeypatch, capsys):
    import zipfile
    monkeypatch.setattr(registry, "load", lambda path=None: entries)
    for name, member in (("atusact-2025.zip", "atusact_2025.dat"), ("atusresp-2025.zip", "atusresp_2025.dat")):
        target = cache.raw_dir("atus-2025", tmp_path) / name
        target.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(target, "w") as archive:
            archive.writestr(member, "CASE,CODE\n1,010101\n")  # well-formed, but another layout
    report = tmp_path / "report.json"
    assert cli.main(["datasets", "all", "--dataset", "atus-2025", "--offline", "--data-dir", str(tmp_path), "--report", str(report)]) == 1
    result = json.loads(report.read_text(encoding="utf-8"))["results"][0]
    assert result["status"] == "failed" and result["kind"] == "convert" and result["real_data_evaluated"] is False
    assert cache.read_manifest("atus-2025", tmp_path)["files"]["atusact-2025.zip"]["pinned_by"] == "provisional"


def test_failure_ratio_threshold():
    entry = {"adapter": {"name": "x", "version": "1"}}
    assert cli.conversion_problem(entry, {"counts": {"records": 99}, "failure_count": 1}) is None
    assert "no records" in cli.conversion_problem(entry, {"counts": {"records": 0}, "failure_count": 0})
    assert "exceed" in cli.conversion_problem(entry, {"counts": {"records": 90}, "failure_count": 10})
    assert cli.conversion_problem({"adapter": {"max_failure_ratio": 0.5}}, {"counts": {"records": 90}, "failure_count": 10}) is None


def test_cli_atus_from_placed_files(entries, atus_files, tmp_path, monkeypatch):
    _place(entries, "atus-2025", atus_files, tmp_path, pin=False)
    monkeypatch.setattr(registry, "load", lambda path=None: entries)
    assert cli.main(["datasets", "all", "--dataset", "atus-2025", "--offline", "--data-dir", str(tmp_path)]) == 0
    manifest = json.loads((tmp_path / "converted" / "atus-2025" / "v1" / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["counts"]["records"] == 3 and manifest["unsupported_labels"] == {"500101": 1}
    assert cache.read_manifest("atus-2025", tmp_path)["files"]["atusact-2025.zip"]["pinned_by"] == "first-successful-conversion"
