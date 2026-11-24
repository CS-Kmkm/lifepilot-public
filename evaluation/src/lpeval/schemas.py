"""Minimal structural checks of converted records, per record schema. A failing record fails `verify`."""
from __future__ import annotations

SPLITS = {"dev", "validation", "test", "train"}


def _check_atus(record: dict) -> list[str]:
    problems = []
    if not record.get("activities"):
        problems.append("no activities")
    for item in record.get("activities", []):
        if not (isinstance(item.get("code"), str) and len(item["code"]) == 6 and item["code"].isdigit()):
            problems.append(f"bad code {item.get('code')!r}")
        if not isinstance(item.get("duration_min"), int) or item["duration_min"] < 0:
            problems.append("bad duration")
    return problems


def _check_receipt(record: dict) -> list[str]:
    gold = record.get("gold") or {}
    problems = []
    if set(gold.get("header", {})) != {"store_name", "store_address", "receipt_id", "date", "time", "total_amount", "tax_amount"}:
        problems.append("header fields differ from the official set")
    for item in gold.get("line_items", []):
        if set(item) != {"item_name", "item_price", "item_quantity"}:
            problems.append("line item fields differ")
    if "currency" not in gold:
        problems.append("currency key missing (null when unknown)")
    return problems


def _check_slots(record: dict) -> list[str]:
    problems = []
    utt = record.get("utt", "")
    for slot in record.get("slots", []):
        if utt[slot["start"]:slot["end"]] != slot["value"]:
            problems.append(f"span of {slot['type']} does not match its value")
    return problems


def _check_text(record: dict) -> list[str]:
    return [] if record.get("gold") is None and isinstance(record.get("text"), str) else ["unlabelled text must have gold null"]


CHECKS = {
    "lifepilot.eval.atus-day/v1": _check_atus,
    "lifepilot.eval.receipt-gold/v1": _check_receipt,
    "lifepilot.eval.slot-gold/v1": _check_slots,
    "lifepilot.eval.unlabelled-text/v1": _check_text,
}


def check(schema: str, record: dict) -> list[str]:
    problems = []
    if not record.get("id"):
        problems.append("missing id")
    if record.get("split") not in SPLITS:
        problems.append(f"unknown split {record.get('split')!r}")
    if "provenance" not in record:
        problems.append("missing provenance")
    if schema not in CHECKS:
        return problems + [f"unknown schema {schema}"]
    return problems + CHECKS[schema](record)
