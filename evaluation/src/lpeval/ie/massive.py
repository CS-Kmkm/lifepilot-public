"""MASSIVE ja-JP slot scores (#229 A05) on lifepilot.eval.slot-gold/v1. A proxy task: never reported as diary performance.

Output: {"slots": [{"type", "value"}]} (offsets optional and unused). `official_style`: slot micro P/R/F1 over the
multiset of (type, NFKC value) per utterance plus the utterance exact-match rate; the official MASSIVE metric is seqeval
over tokens, so this is labelled official-style, not official. Values, not character spans, are compared (changed
from the first A05 design: text systems rarely return offsets), so the right value for another mention counts as
correct. Malformed slots count as wrong (FP, `_invalid`, not in macro) and break the exact match. Intent is not predicted by LP systems: unevaluated.
`lp`: only gold slots with an `lp_type` (date, time, time_of_day, amount); predicted slots map through the same table.
Gold slots of other types are counted in `unsupported_gold` (reported, not silently dropped).
"""
from __future__ import annotations

from collections import Counter

from .common import OutputError, counter_prf, norm_text, parse_json_output, prediction_outcome, runtime_summary

LP_TYPES = {"date": "date", "time": "time", "timeofday": "time_of_day", "change_amount": "amount"}


def parse_slots(raw) -> tuple[list[tuple[str, str]], int]:
    value = parse_json_output(raw)
    if not isinstance(value, dict) or not isinstance(value.get("slots"), list):
        raise OutputError("schema_failure", "output must be an object with a `slots` array")
    slots, invalid = [], 0
    for item in value["slots"]:
        if isinstance(item, dict) and isinstance(item.get("type"), str) and norm_text(item.get("value")):
            slots.append((item["type"], norm_text(item["value"])))
        else:
            invalid += 1
    return slots, invalid


def _bag_counts(counts: dict, gold: Counter, pred: Counter):
    for key in set(gold) | set(pred):
        tp = min(gold[key], pred[key])
        counts.setdefault(key[0], Counter()).update({"tp": tp, "fp": pred[key] - tp, "fn": gold[key] - tp})


def score(records: list[dict], predictions: dict[str, dict]) -> tuple[dict, list[dict]]:
    official, lp = {}, {}
    outcomes, details = Counter(), []
    exact = lp_exact = invalid = 0
    unsupported_gold, out_of_scope = Counter(), 0
    for record in records:
        prediction = predictions.get(record["id"])
        outcome, message = prediction_outcome(prediction)
        pred_slots, bad_here = [], 0
        if outcome == "ok":
            try:
                pred_slots, bad_here = parse_slots(prediction.get("raw"))
                invalid += bad_here
            except OutputError as error:
                outcome, message = error.kind, str(error)
        outcomes[outcome] += 1
        gold = Counter((slot["type"], norm_text(slot["value"])) for slot in record["slots"])
        pred = Counter(pred_slots)
        _bag_counts(official, gold, pred)
        # Malformed slots are wrong predictions (as invalid diary events are): FP in micro, not in macro.
        official.setdefault("_invalid", Counter())["fp"] += bad_here
        exact += outcome == "ok" and gold == pred and bad_here == 0
        unsupported_gold.update(slot["type"] for slot in record["slots"] if slot.get("lp_type") is None)
        lp_gold = Counter((slot["lp_type"], norm_text(slot["value"])) for slot in record["slots"] if slot.get("lp_type"))
        lp_pred = Counter((LP_TYPES[t], v) for t, v in pred_slots if t in LP_TYPES)
        out_of_scope += sum(1 for t, _ in pred_slots if t not in LP_TYPES)
        _bag_counts(lp, lp_gold, lp_pred)
        lp_exact += outcome == "ok" and lp_gold == lp_pred and bad_here == 0
        details.append({"doc_id": record["id"], "split": record["split"], "outcome": outcome, "message": message,
                        "missed": sorted(f"{t}:{v}" for (t, v), n in (gold - pred).items() for _ in range(n)),
                        "extra": sorted(f"{t}:{v}" for (t, v), n in (pred - gold).items() for _ in range(n))})
    n = len(records)
    result = {
        "outcomes": dict(sorted(outcomes.items())), "docs": n, "invalid_slots": invalid,
        "official_style": {"metric": "slot micro F1 on (type, value); official MASSIVE uses seqeval tokens", **counter_prf(official), "exact_match_rate": exact / n if n else None, "intent": "unevaluated: LP systems do not predict intents"},
        "lp": {"task": "proxy", **counter_prf(lp), "exact_match_rate": lp_exact / n if n else None, "unsupported_gold": {"total": sum(unsupported_gold.values()), "by_type": dict(unsupported_gold.most_common(10))}, "out_of_scope_predictions": out_of_scope},
        **runtime_summary([predictions.get(record["id"]) for record in records]),
    }
    return result, details
