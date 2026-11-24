"""JaWildText receipt KIE scores (#229 A05) on lifepilot.eval.receipt-gold/v1.

`official`: a port of llm-jp-eval-mm `src/eval_mm/metrics/jawildtext_receipt_kie_scorer.py` at commit
9f450a580cc1b7c3e7ce1e0a75a2299a9affab5a (Apache-2.0, Copyright the llm-jp-eval-mm authors): JSON extraction,
normalization, token-bag F1 over header and line-item tokens averaged over receipts (a parse error scores 0), and
per-field accuracy averaged over parsed receipts. Deviations, both where upstream would raise: a parsed value that is
not an object is a parse error; a `line_items` that is not a list counts as no line items. The upstream code is not imported; this port is checked against its documented behaviour.

`lp`: the line items mapped to LifePilot purchase_item events (item_name -> item, item_price -> amount in yen,
item_quantity -> quantity) and scored with the diary scorer's one-to-one matching. A gold value that does not map
(price that is not a yen amount after dropping receipt marks, quantity that is not a count) is counted in
`unmapped_gold`, never dropped silently; a predicted value is mapped by the same rule (`unmapped_predicted`).
"""
from __future__ import annotations

import json
import re
import unicodedata
from collections import Counter

from . import diary
from .common import runtime_summary, prediction_outcome

UPSTREAM = {"repository": "https://github.com/llm-jp/llm-jp-eval-mm", "path": "src/eval_mm/metrics/jawildtext_receipt_kie_scorer.py", "commit": "9f450a580cc1b7c3e7ce1e0a75a2299a9affab5a", "license": "Apache-2.0"}
SCALAR_FIELDS = ["store_name", "store_address", "receipt_id", "date", "time", "total_amount", "tax_amount"]
LINE_FIELDS = ("item_name", "item_price", "item_quantity")


# --- official (port) -------------------------------------------------------------------------------------------------
def extract_json(text: str):
    match = re.search(r"```(?:json)?\s*\n?(.*?)\n?```", text, re.DOTALL)
    if match:
        try:
            return json.loads(match.group(1).strip())
        except json.JSONDecodeError:
            pass
    start = text.find("{")
    if start != -1:
        depth = 0
        for i in range(start, len(text)):
            if text[i] == "{":
                depth += 1
            elif text[i] == "}":
                depth -= 1
                if depth == 0:
                    try:
                        return json.loads(text[start:i + 1])
                    except json.JSONDecodeError:
                        pass
                    break
    return None


def normalize(value) -> str:
    if value is None:
        return ""
    text = unicodedata.normalize("NFKC", str(value))
    text = text.lower().strip()
    text = re.sub(r"[¥￥,]", "", text)
    return re.sub(r"\s+", " ", text)


def tokens(data: dict) -> Counter:
    found = []
    for field in SCALAR_FIELDS:
        value = data.get(field)
        if value is not None and (norm := normalize(str(value))):
            found.append(f"{field}:{norm}")
    items = data.get("line_items") or []
    # Deviation 2: upstream iterates any truthy value (a number or `true` raises); a non-list is scored as no items.
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        for sub in LINE_FIELDS:
            value = item.get(sub)
            if value is not None and (norm := normalize(str(value))):
                found.append(f"line_items.{sub}:{norm}")
    return Counter(found)


def token_f1(gold: Counter, pred: Counter) -> dict:
    if not gold and not pred:
        return {"precision": 1.0, "recall": 1.0, "f1": 1.0}
    if not pred:
        return {"precision": 0.0, "recall": 0.0, "f1": 0.0}
    if not gold:
        return {"precision": 0.0, "recall": 1.0, "f1": 0.0}
    correct = sum((gold & pred).values())
    precision, recall = correct / sum(pred.values()), correct / sum(gold.values())
    return {"precision": precision, "recall": recall, "f1": 2 * precision * recall / (precision + recall) if precision + recall else 0.0}


def field_accuracy(gold: dict, pred: dict) -> dict:
    return {f"field_{f}": 1.0 if normalize(str(gold.get(f, ""))) == normalize(str(pred.get(f, ""))) else 0.0 for f in SCALAR_FIELDS}


def official_reference(record: dict) -> dict:
    """The flat reference the upstream task builds: scalar values and line_items of {item_name, item_price, item_quantity}."""
    gold = record["gold"]
    reference = {field: gold["header"][field]["value"] for field in SCALAR_FIELDS}
    reference["line_items"] = [{sub: item[sub]["value"] for sub in LINE_FIELDS} for item in gold["line_items"]]
    return reference


def official_score(reference: dict, raw) -> dict:
    pred = extract_json(raw) if isinstance(raw, str) else None
    if not isinstance(pred, dict):
        return {"f1": 0.0, "precision": 0.0, "recall": 0.0, "field_accuracy": {f"field_{f}": 0.0 for f in SCALAR_FIELDS}, "parse_error": True}
    return {**token_f1(tokens(reference), tokens(pred)), "field_accuracy": field_accuracy(reference, pred), "parse_error": False}


def official_aggregate(scores: list[dict]) -> dict:
    if not scores:
        return {"score": 0.0, "f1": 0.0}
    valid = [s for s in scores if not s["parse_error"]]
    fields = {f"field_{f}": (sum(s["field_accuracy"][f"field_{f}"] for s in valid) / len(valid) if valid else 0.0) for f in SCALAR_FIELDS}
    mean = lambda key: sum(s[key] for s in scores) / len(scores)  # noqa: E731
    return {"score": mean("f1"), "f1": mean("f1"), "precision": mean("precision"), "recall": mean("recall"), "parse_error_count": len(scores) - len(valid), **fields}


# --- LP mapping ------------------------------------------------------------------------------------------------------
# Marks printed next to a line price that do not change the amount: tax category (軽 reduced rate, 外 tax excluded,
# 内/込 tax included, C/* /※ category codes, ↓ discount applied below) and 特 (special price).
_PRICE_MARKS_BEFORE = re.compile(r"^(?:特|[*※])+")
_PRICE_MARKS_AFTER = re.compile(r"(?:[軽外内込*※↓]|C)+$")


def _yen(value):
    """A line amount in yen -> int, after dropping the price marks above; a leading `ー`/`−`/`-` is a discount
    (negative). "¥1,130", "1130円", "*95", "¥110内", "¥398軽", "特 ¥298外", "ー50" map. A unit price ("@100"), a decimal
    or anything else -> None (counted as unmapped, never guessed)."""
    if value is None:
        return None
    text = re.sub(r"[¥￥円,\s]", "", unicodedata.normalize("NFKC", str(value)))
    text = _PRICE_MARKS_AFTER.sub("", _PRICE_MARKS_BEFORE.sub("", text))
    text = re.sub(r"^[ー−‐-]", "-", text)
    text = _PRICE_MARKS_BEFORE.sub("", text) if not text.startswith("-") else "-" + _PRICE_MARKS_BEFORE.sub("", text[1:])
    return int(text) if re.fullmatch(r"-?\d+", text) else None


def _quantity(value):
    if value is None:
        return None
    # Count suffixes only (点 個 コ 枚, x/×); volumes and weights ("0.5L", "300g") are not counts and stay unmapped.
    text = re.sub(r"[x×点個コ枚\s]", "", unicodedata.normalize("NFKC", str(value)).lower())
    return int(text) if re.fullmatch(r"\d+", text) else None


def _events(items: list, unmapped: Counter) -> list[dict]:
    events = []
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        attributes = {}
        name, price, quantity = item.get("item_name"), item.get("item_price"), item.get("item_quantity")
        if name is not None:
            attributes["item"] = name
        for key, value, parse in (("amount", price, _yen), ("quantity", quantity, _quantity)):
            if value is None:
                continue
            parsed = parse(value)
            if parsed is None:
                unmapped[key] += 1  # counted and reported; the same rule applies to gold and predictions
            else:
                attributes[key] = parsed
        events.append({"event_id": f"li{index + 1}", "type": "purchase_item", "status": "actual", "attributes": attributes, "evidence": {}, "mentions": []})
    return events


def lp_doc(record: dict, unmapped: Counter) -> dict:
    items = [{sub: item[sub]["value"] for sub in LINE_FIELDS} for item in record["gold"]["line_items"]]
    return {"doc_id": record["id"], "split": record["split"], "data_kind": "public", "phenomena": [], "text": "", "events": _events(items, unmapped)}


def lp_prediction(prediction: dict | None, unmapped: Counter) -> dict | None:
    """The official-format output re-expressed as lifepilot.eval.ie-output/v1 (an unparseable one stays unparseable)."""
    if prediction is None or prediction.get("error"):
        return prediction
    pred = extract_json(prediction["raw"]) if isinstance(prediction.get("raw"), str) else None
    if not isinstance(pred, dict):
        return {**prediction, "raw": "not json"}
    items = pred.get("line_items") if isinstance(pred.get("line_items"), list) else []
    events = [{"type": e["type"], "status": e["status"], "attributes": e["attributes"]} for e in _events(items, unmapped)]
    return {**prediction, "raw": json.dumps({"events": events}, ensure_ascii=False)}


def score(records: list[dict], predictions: dict[str, dict]) -> tuple[dict, list[dict]]:
    official_scores, lp_scores, details = [], [], []
    unmapped, unmapped_predicted = Counter(), Counter()
    for record in records:
        prediction = predictions.get(record["id"])
        outcome, message = prediction_outcome(prediction)
        official = official_score(official_reference(record), prediction.get("raw") if outcome == "ok" else None)
        official_scores.append(official)
        lp = diary.score_doc(lp_doc(record, unmapped), lp_prediction(prediction, unmapped_predicted))
        lp_scores.append(lp)
        details.append({"doc_id": record["id"], "split": record["split"], "outcome": outcome if outcome != "ok" else ("parse_failure" if official["parse_error"] else "ok"), "message": message, "official": {k: official[k] for k in ("f1", "precision", "recall", "parse_error")}, "lp_errors": lp.errors})
    lp = diary.aggregate(lp_scores)
    lp["unmapped_gold"] = dict(sorted(unmapped.items()))
    lp["unmapped_predicted"] = dict(sorted(unmapped_predicted.items()))
    lp["unevaluated"] = ["header fields (store, date, totals) have no LP purchase_item mapping in Phase 1", "evidence: receipts have polygons, not text spans"]
    runtime = runtime_summary([predictions.get(record["id"]) for record in records])
    result = {"official": {"metric": "jawildtext-receipt-kie", "upstream": UPSTREAM, **official_aggregate(official_scores)}, "lp": lp, **runtime}
    return result, details
