"""HappyDB cleaned_hm.csv -> unlabelled robustness texts (no LifePilot gold).

Usage is blocked in the registry until the license is confirmed; the adapter exists so the conversion is ready and
tested on a synthetic look-alike. Records carry `gold: null` so they can never be scored as human gold.
"""
from __future__ import annotations

import csv
from pathlib import Path

from . import Conversion, assign_split

SCHEMA = "lifepilot.eval.unlabelled-text/v1"


def convert(entry: dict, files: dict[str, Path]) -> Conversion:
    seed = entry["fixed_sample"]["seed"]
    records: list[dict] = []
    failures: list[dict] = []
    with files["cleaned_hm.csv"].open(encoding="utf-8", newline="") as handle:
        for index, row in enumerate(csv.DictReader(handle)):
            try:
                text = row["cleaned_hm"].strip()
                worker = row["wid"].strip()
                records.append({"id": row["hmid"].strip(), "split": assign_split(worker, seed), "text": text, "language": "en", "gold": None, "provenance": {"dataset": entry["id"], "unit": "happy moment", "split_unit": "worker"}})
            except (KeyError, AttributeError) as error:
                failures.append({"row": index, "reason": f"{type(error).__name__}: {error}"})
    return Conversion(SCHEMA, records, {}, failures)


def sample(conversion: Conversion, entry: dict) -> list[dict]:
    return conversion.records[: entry["fixed_sample"]["size"]]
