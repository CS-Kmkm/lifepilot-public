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
`lp.header` (#240): the header mapped to one receipt-level LP record (store_name -> store, date -> local_date,
time -> time HH:MM, total_amount -> total yen, tax_amount -> tax yen) and scored per attribute (exact after
normalization) with per-field and micro P/R/F1. Values that do not map are counted per field in `unmapped_gold` /
`unmapped_predicted` and are not scored; an attribute whose gold does not map is skipped on both sides (a mapped
prediction for it is counted in `skipped_predicted`); a null gold value stays absent.
"""
from __future__ import annotations

import json
import re
import unicodedata
from collections import Counter, defaultdict

from datetime import date as _date

from . import diary
from .common import counter_prf, norm_text, prediction_outcome, runtime_summary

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
    # Count suffixes only (点 個 コ 枚 通 皿, x/×); volumes and weights ("0.5L", "300g") are not counts and stay unmapped.
    text = re.sub(r"[x×点個コ枚通皿\s]", "", unicodedata.normalize("NFKC", str(value)).lower())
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


# Header fields -> attributes of the receipt-level LP record.
HEADER_FIELDS = {"store_name": "store", "date": "local_date", "time": "time", "total_amount": "total", "tax_amount": "tax"}
_ERAS = {"令和": 2018, "平成": 1988}
_DATE_PATTERNS = (
    # Four-digit year: 2025年11月21日, 2025/11/21, 2025-11-21, 2025.11.21.
    r"(?P<year>\d{4})(?:年(?P<m1>\d{1,2})月(?P<d1>\d{1,2})日|(?P<sep>[/.-])(?P<m2>\d{1,2})(?P=sep)(?P<d2>\d{1,2}))",
    # A two-digit year only with the apostrophe of an abbreviated western year ('25.04.27); 25/04/27 is left unmapped.
    r"['’](?P<short>\d{2})(?P<sep>[/.-])(?P<m2>\d{1,2})(?P=sep)(?P<d2>\d{1,2})",
    # A Japanese era: 令和7年11月21日 (元年 = 1).
    r"(?P<era>令和|平成)(?P<eyear>\d{1,2}|元)年(?P<m1>\d{1,2})月(?P<d1>\d{1,2})日",
)
# What may follow a date: a weekday in brackets, e.g. (金) or （金）, which NFKC turns into ASCII brackets.
_WEEKDAY = r"(?:\([月火水木金土日](?:曜日?)?\))?"


def _header_date(value):
    """A receipt date -> YYYY-MM-DD, or None when it is not a whole, valid date in a known form."""
    text = norm_text(value)
    if not text:
        return None
    text = text.replace(" ", "")
    for pattern in _DATE_PATTERNS:
        match = re.fullmatch(pattern + _WEEKDAY, text)
        if not match:
            continue
        groups = match.groupdict()
        if groups.get("year"):
            year = int(groups["year"])
        elif groups.get("short"):
            year = 2000 + int(groups["short"])
        else:
            year = _ERAS[groups["era"]] + (1 if groups["eyear"] == "元" else int(groups["eyear"]))
        month, day = int(groups.get("m1") or groups["m2"]), int(groups.get("d1") or groups["d2"])
        try:
            return _date(year, month, day).isoformat()
        except ValueError:
            return None
    return None


def _header_time(value):
    """19:25, 17:06:21 and 17時06分21秒 (seconds dropped), 22時18分, 午後1時5分 -> HH:MM; anything else -> None."""
    text = (norm_text(value) or "").replace(" ", "")
    match = re.fullmatch(r"(?P<ampm>午前|午後)?(?P<h>\d{1,2})(?::(?P<m1>\d{2})(?::(?P<s1>\d{2}))?|時(?:(?P<m2>\d{1,2})分(?:(?P<s2>\d{1,2})秒)?)?)", text)
    if not match:
        return None
    hour, minute = int(match["h"]), int(match["m1"] or match["m2"] or 0)
    if match["ampm"]:
        if hour > 12:
            return None
        hour = hour % 12 + (12 if match["ampm"] == "午後" else 0)
    if hour > 23 or minute > 59 or int(match["s1"] or match["s2"] or 0) > 59:
        return None
    return f"{hour:02d}:{minute:02d}"


def _amount_pieces(text: str) -> list[str]:
    """Splits at spaces into amounts: a piece without a digit joins the amount next to it (a sign before an amount, "¥ 1,200",
    "金 1,000円"; a unit or mark after it, "1,200 円", "¥398 軽"), so only spaces between two numbers separate amounts."""
    pieces: list[str] = []
    pending = ""
    for part in text.split():
        if not re.search(r"\d", part):
            # A sign or mark printed before an amount belongs to the next amount; a unit or tax mark to the previous one.
            if re.fullmatch(r"[¥￥金特*※]+", part) or not pieces:
                pending += part
            else:
                pieces[-1] += part
            continue
        pieces.append(pending + part)
        pending = ""
    return pieces or ([pending] if pending else [])


def _header_amounts(value) -> set | None:
    if value is None:
        return None
    pieces = _amount_pieces(unicodedata.normalize("NFKC", str(value)).strip())
    return {_yen(re.sub(r"(?<=\d)-$", "", re.sub(r"^金", "", piece))) for piece in pieces} if pieces else None


def _header_total(value):
    """The total -> int yen with the line-price rule (`_yen`: marks, a leading `ー` = negative), plus a leading `金`
    (金2,200円) and a trailing `-` (¥990-). The same amount printed twice ("¥2,176 ¥2,176") maps once; two different
    amounts and `.` as a thousands separator ("¥1.414", ambiguous with a decimal) do not map."""
    amounts = _header_amounts(value)
    return amounts.pop() if amounts and len(amounts) == 1 and None not in amounts else None


def _header_tax(value):
    """The tax -> int yen by the same rule, but only when one amount is printed: several amounts, even equal ones
    ("¥50 ¥50"), may be taxes per rate (8% and 10%) whose sum is the tax, so they do not map (counted, never guessed)."""
    amounts = _header_amounts(value)
    pieces = _amount_pieces(unicodedata.normalize("NFKC", str(value)).strip()) if value is not None else []
    return amounts.pop() if amounts and len(pieces) == 1 and None not in amounts else None


# Kept for callers of the earlier name: the total's rule.
_header_yen = _header_total

HEADER_NORMALIZE = {"store": lambda value: norm_text(value) or None, "local_date": _header_date, "time": _header_time, "total": _header_total, "tax": _header_tax}


def header_record(data: dict, unmapped: Counter, skipped: set | None = None) -> dict:
    """The receipt-level LP record of a header ({official field: value}). Null stays absent; a value that does not map is
    counted in `unmapped` under its LP attribute (and added to `skipped`, if given)."""
    record = {}
    for field, key in HEADER_FIELDS.items():
        value = data.get(field)
        if value is None:
            continue
        mapped = HEADER_NORMALIZE[key](value)
        if mapped is None:
            unmapped[key] += 1
            if skipped is not None:
                skipped.add(key)
        else:
            record[key] = mapped
    return record


def score_header(gold: dict, pred: dict | None, counts: dict[str, Counter], skipped: set = frozenset(), skipped_predicted: Counter | None = None) -> list[dict]:
    """Per-attribute tp/fp/fn of two header records (pred None: the prediction failed, every gold value is missed).
    An attribute whose gold value does not map (`skipped`) is not scored on either side: a mapped prediction for it is
    counted in `skipped_predicted`, not as a false positive."""
    errors = []
    pred = pred or {}
    for key in HEADER_FIELDS.values():
        if key in skipped:
            if key in pred and skipped_predicted is not None:
                skipped_predicted[key] += 1
            continue
        in_gold, in_pred = key in gold, key in pred
        counter = counts[key]
        if in_gold and in_pred and gold[key] == pred[key]:
            counter["tp"] += 1
        elif in_gold and in_pred:
            counter["fp"] += 1
            counter["fn"] += 1
            errors.append({"kind": "wrong_value", "attribute": key, "gold": gold[key], "predicted": pred[key]})
        elif in_gold:
            counter["fn"] += 1
            errors.append({"kind": "missing_value", "attribute": key, "gold": gold[key]})
        elif in_pred:
            counter["fp"] += 1
            errors.append({"kind": "unsupported_value", "attribute": key, "predicted": pred[key]})
    return errors


def lp_doc(record: dict, unmapped: Counter) -> dict:
    items = [{sub: item[sub]["value"] for sub in LINE_FIELDS} for item in record["gold"]["line_items"]]
    return {"doc_id": record["id"], "split": record["split"], "data_kind": "public", "phenomena": [], "text": "", "events": _events(items, unmapped)}


def lp_prediction(prediction: dict | None, unmapped: Counter) -> dict | None:
    """The official-format output re-expressed as lifepilot.eval.ie-output/v2 (an unparseable one stays unparseable)."""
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
    header_counts: dict[str, Counter] = defaultdict(Counter)
    header_unmapped, header_unmapped_predicted, header_skipped_predicted = Counter(), Counter(), Counter()
    for record in records:
        prediction = predictions.get(record["id"])
        outcome, message = prediction_outcome(prediction)
        official = official_score(official_reference(record), prediction.get("raw") if outcome == "ok" else None)
        official_scores.append(official)
        lp = diary.score_doc(lp_doc(record, unmapped), lp_prediction(prediction, unmapped_predicted))
        lp_scores.append(lp)
        parsed = extract_json(prediction["raw"]) if outcome == "ok" and isinstance(prediction.get("raw"), str) else None
        skipped: set = set()
        gold_header = header_record({field: record["gold"]["header"][field]["value"] for field in HEADER_FIELDS}, header_unmapped, skipped)
        header_errors = score_header(gold_header, header_record(parsed, header_unmapped_predicted) if isinstance(parsed, dict) else None, header_counts, skipped, header_skipped_predicted)
        details.append({"doc_id": record["id"], "split": record["split"], "outcome": outcome if outcome != "ok" else ("parse_failure" if official["parse_error"] else "ok"), "message": message, "official": {k: official[k] for k in ("f1", "precision", "recall", "parse_error")}, "lp_errors": lp.errors, "lp_header_errors": header_errors})
    lp = diary.aggregate(lp_scores)
    lp["unmapped_gold"] = dict(sorted(unmapped.items()))
    lp["unmapped_predicted"] = dict(sorted(unmapped_predicted.items()))
    for key in HEADER_FIELDS.values():
        header_counts[key].update({})  # every field is listed, also without gold or predictions
    lp["header"] = {"mapping": HEADER_FIELDS, **counter_prf(header_counts), "unmapped_gold": {key: header_unmapped[key] for key in HEADER_FIELDS.values()}, "unmapped_predicted": {key: header_unmapped_predicted[key] for key in HEADER_FIELDS.values()},
                   "skipped_predicted": {key: header_skipped_predicted[key] for key in HEADER_FIELDS.values()}}
    lp["unevaluated"] = ["header fields without an LP attribute (store_address, receipt_id)", "evidence: receipts have polygons, not text spans", "linking/relations: receipts have no relation gold"]
    runtime = runtime_summary([predictions.get(record["id"]) for record in records])
    result = {"official": {"metric": "jawildtext-receipt-kie", "upstream": UPSTREAM, **official_aggregate(official_scores)}, "lp": lp, **runtime}
    return result, details
