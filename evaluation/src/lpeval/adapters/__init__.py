"""Dataset adapters. Each turns verified raw files into JSON records of one versioned schema.

An adapter returns `Conversion`: the records (all of them, in a deterministic order), per-split counts, the count of
labels LifePilot cannot represent (kept, never dropped silently) and every row that failed to parse (kept with reason).
"""
from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from typing import Callable


@dataclass
class Conversion:
    schema: str
    records: list[dict]
    unsupported_labels: dict[str, int] = field(default_factory=dict)
    failures: list[dict] = field(default_factory=list)
    # Facts about the source the manifest should carry (e.g. official ids that are not unique and how they were resolved).
    notes: dict = field(default_factory=dict)

    def split_counts(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        for record in self.records:
            counts[record["split"]] = counts.get(record["split"], 0) + 1
        return dict(sorted(counts.items()))


def assign_split(key: str, seed: int, parts: tuple[tuple[str, int], ...] = (("dev", 60), ("validation", 20), ("test", 20))) -> str:
    """Deterministic split of a unit (person, source, scenario) by hash: the same key always lands in the same part."""
    bucket = int(hashlib.sha256(f"{seed}:{key}".encode()).hexdigest()[:8], 16) % 100
    upper = 0
    for name, share in parts:
        upper += share
        if bucket < upper:
            return name
    return parts[-1][0]


def get(name: str) -> Callable:
    from . import atus, happydb, jawildtext_receipt, massive

    adapters = {"atus": atus, "jawildtext_receipt": jawildtext_receipt, "massive": massive, "happydb": happydb}
    if name not in adapters:
        raise KeyError(f"unknown adapter {name}")
    return adapters[name]
