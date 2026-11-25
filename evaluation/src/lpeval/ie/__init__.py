"""IE scorers (#229 A05). `score_files` reads gold and prediction JSONL and returns one score per series.

Series are never pooled across data kinds or splits: diary docs are grouped by (data_kind, split), MASSIVE by split,
receipts by their single official split. Docs without a prediction line are failures in the denominator.
"""
from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from pathlib import Path

from . import diary, massive, receipt
from .common import DETAIL_SCHEMA, PREDICTION_SCHEMA, SCORE_SCHEMA

TASKS = {
    # task: (accepted gold record schemas, id key, scorer, data kind of the series key or None to use the doc's own).
    # diary-gold/v2 adds the optional `distractors[]` and `relations[]` to v1 (#240): v1 files are still valid input.
    "diary": (("lifepilot.eval.diary-gold/v1", "lifepilot.eval.diary-gold/v2"), "doc_id", diary.score, None),
    "receipt": (("lifepilot.eval.receipt-gold/v1",), "id", receipt.score, "public"),
    "massive": (("lifepilot.eval.slot-gold/v1",), "id", massive.score, "public"),
}


class InputError(Exception):
    """A gold or prediction file the scorer cannot use: a harness failure, not a model failure."""


def _read_jsonl(path: Path) -> tuple[list[dict], str]:
    data = path.read_bytes()
    records = []
    for number, line in enumerate(data.decode("utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            records.append(json.loads(line))
        except json.JSONDecodeError as error:
            raise InputError(f"{path}:{number}: not JSON ({error.msg})") from None
    return records, hashlib.sha256(data).hexdigest()


def read_predictions(path: Path, task: str) -> tuple[dict[str, dict], dict]:
    lines, sha = _read_jsonl(path)
    predictions, systems = {}, set()
    for number, line in enumerate(lines, 1):
        if line.get("schema") != PREDICTION_SCHEMA or not isinstance(line.get("doc_id"), str):
            raise InputError(f"{path}: line {number} is not a {PREDICTION_SCHEMA} record with a doc_id")
        if line.get("task") != task:
            raise InputError(f"{path}: line {number} is for task {line.get('task')!r}, not {task!r}")
        if line["doc_id"] in predictions:
            raise InputError(f"{path}: two predictions for {line['doc_id']}")
        predictions[line["doc_id"]] = line
        system = line.get("system") or {}
        systems.add(json.dumps(system, sort_keys=True))
    if len(systems) > 1:
        raise InputError(f"{path}: predictions from more than one system")
    return predictions, {"path": str(path), "sha256": sha, "lines": len(lines), "system": json.loads(next(iter(systems))) if systems else None}


def score_files(task: str, gold_path: Path, predictions_path: Path, answered_only: bool = False) -> tuple[dict, list[dict]]:
    """`answered_only` scores only the documents whose prediction line exists and carries no error (a run cut short by
    a usage limit): the report says so and counts the documents left out. The default keeps every failure in the
    denominator."""
    if task not in TASKS:
        raise InputError(f"unknown task {task!r}; known: {', '.join(TASKS)}")
    schemas, id_key, scorer, kind = TASKS[task]
    records, gold_sha = _read_jsonl(gold_path)
    for record in records:
        if task == "diary" and record.get("schema") not in schemas:
            raise InputError(f"{gold_path}: a record is not {' or '.join(schemas)}")
        if not isinstance(record.get(id_key), str):
            raise InputError(f"{gold_path}: a record has no {id_key}")
    ids = {record[id_key] for record in records}
    if len(ids) != len(records):
        raise InputError(f"{gold_path}: record ids are not unique; a duplicated id cannot be scored one-to-one")
    predictions, prediction_info = read_predictions(predictions_path, task)
    left_out = 0
    if answered_only:
        kept = [record for record in records if record[id_key] in predictions and not predictions[record[id_key]].get("error")]
        left_out = len(records) - len(kept)
        records = kept
    groups = defaultdict(list)
    for record in records:
        groups[f"{kind or record['data_kind']}/{record['split']}"].append(record)
    series, details = {}, []
    for key, group in sorted(groups.items()):
        result, group_details = scorer(group, predictions)
        series[key] = result
        details.extend({"schema": DETAIL_SCHEMA, "task": task, "series": key, **item} for item in group_details)
    report = {
        "schema": SCORE_SCHEMA, "task": task, "gold": {"path": str(gold_path), "sha256": gold_sha, "records": len(records), "record_schema": sorted({record.get("schema", schemas[0]) for record in records}) if task == "diary" else schemas[0]},
        "predictions": {**prediction_info, "unknown_doc_ids": sorted(set(predictions) - ids)[:50], "unknown_count": len(set(predictions) - ids)},
        "series": series,
        "answered_only": {"applied": answered_only, "left_out": left_out},
    }
    return report, details
