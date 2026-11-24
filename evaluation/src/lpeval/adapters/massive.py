"""MASSIVE ja-JP -> slot gold records, official splits kept.

`annot_utt` brackets (`[date : 今週] は ...`) are parsed into slots with character spans in `utt`. Only slot types
LifePilot can represent as date/time/quantity (date, time, time of day, amount) are marked `supported`; the rest stay in the record and are
counted as unsupported labels. This is a proxy task: reports must not present it as diary-extraction performance.
"""
from __future__ import annotations

import re
from pathlib import Path

from . import Conversion

SCHEMA = "lifepilot.eval.slot-gold/v1"
# #229: only date/time/quantity-like slots are evaluated; everything else is kept and counted as unsupported.
SUPPORTED = {"date": "date", "time": "time", "timeofday": "time_of_day", "change_amount": "amount"}
BRACKET = re.compile(r"\[\s*([^:\]]+?)\s*:\s*([^\]]*?)\s*\]")


def parse_annotation(annot: str, utt: str) -> list[dict]:
    """Slots in order with their [start, end) span in `utt`.

    In ja-JP `annot_utt` separates brackets with spaces that `utt` does not have. Each span is therefore placed by
    alignment, not by search: the k-th non-space character of the annotation's plain text is the k-th non-space
    character of `utt`, so a value that also occurs earlier in the sentence still gets its own position.
    Raises ValueError when the text does not line up (the row is reported as a failure, not dropped silently).
    """
    squash = lambda text: re.sub(r"\s+", "", text)
    plain = BRACKET.sub(lambda match: match.group(2), annot)
    if squash(plain) != squash(utt):
        raise ValueError(f"annotation does not reproduce the utterance: {plain!r} != {utt!r}")
    positions = [index for index, char in enumerate(utt) if not char.isspace()]
    slots: list[dict] = []
    before = 0  # non-space characters of the plain text before the current bracket
    cursor = 0
    for match in BRACKET.finditer(annot):
        before += len(squash(annot[cursor:match.start()]))
        value = match.group(2)
        width = len(squash(value))
        if not width:
            raise ValueError(f"empty slot value for {match.group(1)!r}")
        start, end = positions[before], positions[before + width - 1] + 1
        if squash(utt[start:end]) != squash(value):
            raise ValueError(f"slot {match.group(1)!r} does not align: {utt[start:end]!r} != {value!r}")
        slots.append({"type": match.group(1), "value": utt[start:end], "start": start, "end": end})
        before += width
        cursor = match.end()
    return slots


def convert(entry: dict, files: dict[str, Path]) -> Conversion:
    import pyarrow.parquet as pq

    records: list[dict] = []
    failures: list[dict] = []
    unsupported: dict[str, int] = {}
    for spec in entry["source"]["files"]:
        table = pq.read_table(files[spec["name"]], columns=["id", "partition", "intent", "utt", "annot_utt"])
        for row in table.to_pylist():
            try:
                slots = parse_annotation(row["annot_utt"], row["utt"])
            except ValueError as error:
                failures.append({"id": row["id"], "split": spec["split"], "reason": str(error)})
                continue
            for slot in slots:
                slot["lp_type"] = SUPPORTED.get(slot["type"])
                if slot["lp_type"] is None:
                    unsupported[slot["type"]] = unsupported.get(slot["type"], 0) + 1
            records.append({
                "id": f"{spec['split']}:{row['id']}",
                "split": spec["split"],
                "utt": row["utt"],
                "intent": row["intent"],
                "slots": slots,
                "provenance": {"dataset": entry["id"], "task": "proxy-slot-filling", "gold": "official annot_utt"},
            })
    return Conversion(SCHEMA, records, dict(sorted(unsupported.items())), failures)


def sample(conversion: Conversion, entry: dict) -> list[dict]:
    size = entry["fixed_sample"]["size"]
    picked: list[dict] = []
    for split in ("train", "validation", "test"):
        picked += [record for record in conversion.records if record["split"] == split][:size]
    return picked
