"""lpeval datasets {list,fetch,convert,verify,all} — non-interactive, JSON report, exit 1 when an allowed dataset fails.

A dataset whose usage is not allowed is reported as `blocked` (not a failure, never fetched). Fetch failures are typed
(refused / unavailable / checksum / offline) and never replaced by other data: the report says the real-data step is
not done. Converted output: <data>/converted/<id>/v<adapter>/{records.jsonl, sample.jsonl, manifest.json}.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from . import MANIFEST_SCHEMA, REPORT_SCHEMA, adapters, cache, registry, schemas


def _files_to_use(entry: dict, full: bool) -> list[dict]:
    files = entry["source"]["files"]
    if entry["adapter"]["name"] == "jawildtext_receipt" and not full:
        return files[:1]  # the fixed sample comes from shard 0; --full takes all eight
    return files


def converted_dir(entry: dict, root: Path) -> Path:
    return root / "converted" / entry["id"] / f"v{entry['adapter']['version']}"


def _write_jsonl(path: Path, records: list[dict]) -> str:
    text = "".join(json.dumps(record, ensure_ascii=False, sort_keys=True) + "\n" for record in records)
    path.write_text(text, encoding="utf-8", newline="\n")
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def fetch(entry: dict, args) -> dict[str, Path]:
    return {spec["name"]: cache.acquire(entry, spec, offline=args.offline, root=args.data_dir) for spec in _files_to_use(entry, args.full)}


def convert(entry: dict, files: dict[str, Path], args) -> dict:
    module = adapters.get(entry["adapter"]["name"])
    out = converted_dir(entry, args.data_dir)
    out.mkdir(parents=True, exist_ok=True)
    if entry["adapter"]["name"] == "jawildtext_receipt":
        conversion = module.convert(entry, files, limit=None if args.full else entry["fixed_sample"]["size"], image_dir=out / "images")
    else:
        conversion = module.convert(entry, files)
    picked = module.sample(conversion, entry)
    manifest = {
        "schema": MANIFEST_SCHEMA,
        "dataset": entry["id"], "data_kind": entry["data_kind"], "version": entry["version"], "revision": entry["source"].get("revision"),
        "adapter": entry["adapter"], "record_schema": conversion.schema, "license": entry["license"]["id"], "usage": entry["usage"],
        "raw": {name: cache.sha256_file(path) for name, path in sorted(files.items())},
        "counts": {"records": len(conversion.records), "sample": len(picked), "splits": conversion.split_counts(), "sample_splits": adapters.Conversion(conversion.schema, picked).split_counts()},
        "unsupported_labels": conversion.unsupported_labels,
        "unsupported_label_total": sum(conversion.unsupported_labels.values()),
        "failures": conversion.failures[:200], "failure_count": len(conversion.failures),
        "converted_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "partial": entry["adapter"]["name"] == "jawildtext_receipt" and not args.full,
        "notes": conversion.notes,
    }
    manifest["records_sha256"] = _write_jsonl(out / "records.jsonl", conversion.records)
    manifest["sample_sha256"] = _write_jsonl(out / "sample.jsonl", picked)
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return manifest


def verify(entry: dict, args) -> dict:
    out = converted_dir(entry, args.data_dir)
    manifest_path = out / "manifest.json"
    if not manifest_path.exists():
        raise cache.AcquisitionError("unavailable", f"{entry['id']}: not converted yet ({manifest_path})")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    problems: list[str] = []
    for name, sha in manifest["raw"].items():
        spec = next(spec for spec in entry["source"]["files"] if spec["name"] == name)
        if cache.verify_file(entry["id"], spec, cache.raw_dir(entry["id"], args.data_dir) / name, args.data_dir) != sha:
            problems.append(f"raw {name} changed since conversion")
    for file, key in (("records.jsonl", "records_sha256"), ("sample.jsonl", "sample_sha256")):
        if hashlib.sha256((out / file).read_bytes()).hexdigest() != manifest[key]:
            problems.append(f"{file} changed since conversion")
    bad = 0
    seen: dict[str, int] = {}
    for line in (out / "records.jsonl").read_text(encoding="utf-8").splitlines():
        record = json.loads(line)
        seen[record.get("id")] = seen.get(record.get("id"), 0) + 1
        found = schemas.check(manifest["record_schema"], record)
        if found:
            bad += 1
            if bad <= 5:
                problems.append("; ".join(found))
    if bad:
        problems.append(f"{bad} records fail the {manifest['record_schema']} checks")
    duplicates = sorted(str(key) for key, count in seen.items() if count > 1)
    if duplicates:
        problems.append(f"{len(duplicates)} record ids are not unique (e.g. {', '.join(duplicates[:5])}): convert again")
    return {"problems": problems, "records": manifest["counts"]["records"]}


# Share of source rows that may fail to parse before a conversion counts as failed (registry may set its own).
DEFAULT_MAX_FAILURE_RATIO = 0.01


def conversion_problem(entry: dict, manifest: dict) -> str | None:
    """A conversion with no records or too many failed rows is a failure, not a pass with a large failure_count."""
    records, failures = manifest["counts"]["records"], manifest["failure_count"]
    if records == 0:
        return f"no records converted ({failures} failures)"
    limit = entry["adapter"].get("max_failure_ratio", DEFAULT_MAX_FAILURE_RATIO)
    ratio = failures / (records + failures)
    return f"{failures} failed rows ({ratio:.1%}) exceed the allowed {limit:.1%}" if ratio > limit else None


def run_dataset(entry: dict, action: str, args) -> dict:
    result = {"dataset": entry["id"], "data_kind": entry["data_kind"], "license": entry["license"]["id"], "external_inference": entry["usage"]["external_inference"]}
    if not entry["usage"]["allowed"]:
        return {**result, "status": "blocked", "reason": entry["usage"].get("blocked_reason", "usage not allowed")}
    stage = "fetch"
    try:
        if action in ("fetch", "convert", "all"):
            files = fetch(entry, args)
            result["fetched"] = sorted(files)
        if action in ("convert", "all"):
            stage = "convert"
            manifest = convert(entry, files, args)
            problem = conversion_problem(entry, manifest)
            if problem:
                return {**result, "status": "failed", "kind": "convert", "error": problem, "failure_count": manifest["failure_count"], "real_data_evaluated": False}
            result.update({"counts": manifest["counts"], "unsupported_label_total": manifest["unsupported_label_total"], "failure_count": manifest["failure_count"], "partial": manifest["partial"]})
        if action in ("verify", "all"):
            stage = "verify"
            checked = verify(entry, args)
            if checked["problems"]:
                return {**result, "status": "failed", "kind": "verify", "problems": checked["problems"]}
        if action in ("convert", "all"):
            # A provisional pin is confirmed only after the conversion passed its checks (and verify, for `all`).
            cache.confirm(entry["id"], sorted(files), args.data_dir)
        return {**result, "status": "ok"}
    except cache.AcquisitionError as error:
        return {**result, "status": "failed", "kind": error.kind, "error": str(error), "real_data_evaluated": False}
    except Exception as error:  # noqa: BLE001 - any adapter/verify error is this dataset's failure, reported, not a crash
        return {**result, "status": "failed", "kind": stage, "error": f"{type(error).__name__}: {error}", "real_data_evaluated": False}


def _ie_score(args) -> int:
    """Exit 0 with a score whatever the model did; exit 2 only when the inputs cannot be scored (harness failure)."""
    from . import ie

    try:
        report, details = ie.score_files(args.task, args.gold, args.predictions, answered_only=args.answered_only)
    except (ie.InputError, OSError) as error:
        print(f"lpeval ie score: {error}", file=sys.stderr)
        return 2
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    if args.details:
        args.details.write_text("".join(json.dumps(item, ensure_ascii=False, default=str) + "\n" for item in details), encoding="utf-8", newline="\n")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="lpeval")
    sub = parser.add_subparsers(dest="group", required=True)
    datasets = sub.add_parser("datasets")
    datasets.add_argument("action", choices=["list", "fetch", "convert", "verify", "all"], nargs="?", default="all")
    datasets.add_argument("--dataset", action="append", help="dataset id (repeatable); default: every registered dataset")
    datasets.add_argument("--offline", action="store_true", help="never download; use only cached files")
    datasets.add_argument("--full", action="store_true", help="convert the whole dataset instead of the fixed sample source")
    datasets.add_argument("--data-dir", type=Path, default=cache.DATA_ROOT)
    datasets.add_argument("--report", type=Path, help="also write the JSON report to this file")
    ie = sub.add_parser("ie")
    ie_sub = ie.add_subparsers(dest="action", required=True)
    ie_score = ie_sub.add_parser("score", help="score one prediction file against one gold file (JSON to --out)")
    ie_score.add_argument("--task", required=True, choices=["diary", "receipt", "massive"])
    ie_score.add_argument("--gold", type=Path, required=True)
    ie_score.add_argument("--predictions", type=Path, required=True)
    ie_score.add_argument("--out", type=Path, required=True)
    ie_score.add_argument("--details", type=Path, help="per-doc errors (JSONL); omit for final (test/challenge) runs")
    ie_score.add_argument("--answered-only", action="store_true", help="score only documents with an error-free prediction (runs cut short by a usage limit); the report records how many were left out")
    args = parser.parse_args(argv)
    if args.group == "ie":
        return _ie_score(args)

    entries = registry.load()
    if args.action == "list":
        print(json.dumps([{key: entry[key] for key in ("id", "title", "data_kind", "version", "url", "license", "usage", "splits", "adapter", "fixed_sample")} for entry in entries], indent=2, ensure_ascii=False))
        return 0
    chosen = [registry.find(entries, dataset_id) for dataset_id in args.dataset] if args.dataset else entries
    results = [run_dataset(entry, args.action, args) for entry in chosen]
    report = {"schema": REPORT_SCHEMA, "action": args.action, "offline": args.offline, "full": args.full, "data_dir": str(args.data_dir), "results": results}
    text = json.dumps(report, indent=2, ensure_ascii=False)
    print(text)
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(text + "\n", encoding="utf-8")
    return 1 if any(result["status"] == "failed" for result in results) else 0


if __name__ == "__main__":
    sys.exit(main())
