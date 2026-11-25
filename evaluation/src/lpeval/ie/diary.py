"""LP score of event extraction on lifepilot.eval.diary-gold/v1 and v2 (#229 A05, #240).

Gold events hold only values rendered in the text. Predicted events are matched one-to-one per document (same type
plus an anchor: equal title/item, overlapping spans, or for sleep any equal attribute), by maximum weight. Every failure
(missing prediction, system error, parse or schema failure, invalid event) stays in the denominator. The design and the
meaning of each counter are in docs/evaluation/ie.md.

Relations (#240): diary-gold/v2 docs may carry the optional `relations[]` ({type, head, tail} with event ids); ie-output/v2 predictions
may carry a top-level `relations[]` ({type, head, tail} with 0-based indexes into the predicted `events`). A predicted
relation is correct when its type is equal and both endpoints are matched (by the event assignment) to the gold head and
tail. A series without relation gold reports `relations.micro` as null ("not covered").
"""
from __future__ import annotations

from collections import Counter, defaultdict

from .common import OutputError, assign, counter_prf, norm_date, norm_number, norm_text, norm_time, parse_json_output, prediction_outcome, prf, runtime_summary

TYPES = ("activity", "sleep", "purchase_item")
STATUSES = ("actual", "planned", "negated")
ALLOWED = {
    "activity": ("title", "local_date", "start", "end", "end_local_date", "duration_minutes"),
    "sleep": ("local_date", "start", "end", "end_local_date"),
    "purchase_item": ("item", "quantity", "unit", "amount", "local_date"),
}
NORMALIZE = {
    "title": norm_text, "item": norm_text, "unit": norm_text,
    "local_date": norm_date, "end_local_date": norm_date,
    "start": norm_time, "end": norm_time,
    "duration_minutes": norm_number, "quantity": norm_number, "amount": norm_number,
}
ANCHOR = {"activity": "title", "purchase_item": "item"}
UNKNOWN_KEY = "_unknown"
# High-risk categories (issue #229 A05): attribute keys, or the status / distractor rule named in `kind`.
HIGH_RISK_ATTRIBUTES = {"amount": ("amount",), "inventory": ("quantity", "unit"), "date": ("local_date", "end_local_date")}
HIGH_SEVERITY_ATTRIBUTES = {key for keys in HIGH_RISK_ATTRIBUTES.values() for key in keys}
INVALID = object()  # a predicted value that does not normalize: always wrong


def _spans(value, text_length: int) -> tuple[list[tuple[int, int]], int]:
    """Valid (start, end) spans and the number of invalid ones (not a pair of ints inside the text)."""
    if value is None:
        return [], 0
    items = value if isinstance(value, list) else [value]
    valid, invalid = [], 0
    for item in items:
        start, end = (item.get("start"), item.get("end")) if isinstance(item, dict) else (None, None)
        if isinstance(start, int) and isinstance(end, int) and not isinstance(start, bool) and not isinstance(end, bool) and 0 <= start < end <= text_length:
            valid.append((start, end))
        else:
            invalid += 1
    return valid, invalid


def _overlaps(a: list[tuple[int, int]], b: list[tuple[int, int]]) -> int:
    return sum(1 for s1, e1 in a for s2, e2 in b if max(s1, s2) < min(e1, e2))


def _gold_spans(event: dict) -> list[tuple[int, int]]:
    spans = [(m["start"], m["end"]) for m in event.get("mentions", [])]
    spans += [(s["start"], s["end"]) for values in event.get("evidence", {}).values() for s in values]
    return spans


def _index(value, size: int) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and 0 <= value < size else None


def parse_relations(value: dict, size: int) -> tuple[list[dict], int]:
    """Predicted relations ({type, head, tail}, indexes into `events`) and the number of invalid ones: not an object, a
    type that is not a string, or a head/tail that is not an index of a predicted event. A `relations` that is present
    but not an array is one invalid relation (the events are still scored)."""
    if value.get("relations") is None:
        return [], 0
    if not isinstance(value["relations"], list):
        return [], 1
    relations, invalid = [], 0
    for item in value["relations"]:
        head = _index(item.get("head"), size) if isinstance(item, dict) else None
        tail = _index(item.get("tail"), size) if isinstance(item, dict) else None
        if head is None or tail is None or not isinstance(item.get("type"), str):
            invalid += 1
            continue
        relations.append({"type": item["type"], "head": head, "tail": tail})
    return relations, invalid


def parse_events(raw, text_length: int) -> tuple[list[dict], Counter, list[dict]]:
    """Predicted events and relations of a lifepilot.eval.ie-output/v1 or v2 output. Raises OutputError for a doc-level failure."""
    value = parse_json_output(raw)
    if not isinstance(value, dict) or not isinstance(value.get("events"), list):
        raise OutputError("schema_failure", "output must be an object with an `events` array")
    counts = Counter()
    events = []
    for index, item in enumerate(value["events"]):
        if not (isinstance(item, dict) and item.get("type") in TYPES and item.get("status") in STATUSES and isinstance(item.get("attributes", {}), dict)):
            counts["invalid_events"] += 1
            events.append({"index": index, "invalid": True})
            continue
        attributes = {}
        for key, raw_value in item.get("attributes", {}).items():
            if key not in ALLOWED[item["type"]]:
                counts["unknown_attributes"] += 1
                attributes.setdefault(UNKNOWN_KEY, []).append(key)
                continue
            if raw_value is None:
                continue  # explicit null = not predicted (unknown is not a value)
            normalized = NORMALIZE[key](raw_value)
            if normalized is None:
                counts["invalid_values"] += 1
                normalized = INVALID
            attributes[key] = normalized
        evidence, invalid_evidence, bad = {}, {}, 0
        raw_evidence = item.get("evidence") if isinstance(item.get("evidence"), dict) else {}
        for key, spans in raw_evidence.items():
            evidence[key], invalid = _spans(spans, text_length)
            invalid_evidence[key] = invalid
            bad += invalid
        mentions, invalid = _spans(item.get("mentions"), text_length)
        counts["invalid_evidence"] += bad + invalid
        events.append({"index": index, "invalid": False, "type": item["type"], "status": item["status"], "attributes": attributes, "evidence": evidence, "invalid_evidence": invalid_evidence, "mentions": mentions})
    relations, invalid = parse_relations(value, len(value["events"]))
    counts["invalid_relations"] += invalid
    return events, counts, relations


def _pred_spans(event: dict) -> list[tuple[int, int]]:
    return list(event["mentions"]) + [span for spans in event["evidence"].values() for span in spans]


def _gold_value(key: str, value):
    return NORMALIZE[key](value) if key in NORMALIZE else value


def _weight(gold: dict, pred: dict) -> float | None:
    """None when the pair may not match; otherwise anchor > status > equal attributes > span overlap."""
    if pred["invalid"] or pred["type"] != gold["type"]:
        return None
    equal = sum(1 for key, value in gold["attributes"].items() if key in pred["attributes"] and pred["attributes"][key] is not INVALID and pred["attributes"][key] == _gold_value(key, value))
    anchor_key = ANCHOR.get(gold["type"])
    has_anchor = anchor_key is not None and anchor_key in gold["attributes"]
    anchor = has_anchor and pred["attributes"].get(anchor_key) == _gold_value(anchor_key, gold["attributes"][anchor_key])
    overlap = _overlaps(_pred_spans(pred), _gold_spans(gold))
    # Without a name in gold (sleep; a receipt line whose name is null) any equal attribute is the anchor.
    if not (anchor or overlap or (not has_anchor and equal)):
        return None
    return 1000 * anchor + 100 * (pred["status"] == gold["status"]) + 10 * equal + min(overlap, 9)


class DocScore:
    """Counters of one document; summed by `aggregate`."""

    def __init__(self, doc: dict):
        self.doc_id, self.split, self.data_kind, self.phenomena = doc["doc_id"], doc["split"], doc["data_kind"], doc.get("phenomena", [])
        self.outcome, self.message = "ok", None
        self.events, self.strict, self.exact = defaultdict(Counter), defaultdict(Counter), defaultdict(Counter)
        self.attributes, self.evidence, self.counts = defaultdict(Counter), Counter(), Counter()
        self.status = Counter()  # (gold, pred) pairs of matched events
        self.high_risk = defaultdict(Counter)
        self.errors: list[dict] = []
        self.gold_attributes = 0
        self.gold_attributes_predicted = 0
        self.high_risk_gold = Counter()  # gold attributes per key, for the high-risk table
        self.relations = Counter()  # tp / fp / fn of relations
        self.relation_gold = 0

    def error(self, severity: str, kind: str, **fields):
        self.errors.append({"severity": severity, "kind": kind, **fields})


def _risk_attribute(score: DocScore, key: str, kind: str):
    for category, keys in HIGH_RISK_ATTRIBUTES.items():
        if key in keys:
            score.high_risk[category][kind] += 1


def _score_attributes(score: DocScore, gold: dict | None, pred: dict | None) -> bool:
    """Attribute counters of a matched pair, or of an unmatched gold (pred None) / prediction (gold None). True if all equal."""
    gold_attrs = {key: _gold_value(key, value) for key, value in (gold["attributes"] if gold else {}).items()}
    pred_attrs = dict(pred["attributes"]) if pred else {}
    unknown = pred_attrs.pop(UNKNOWN_KEY, [])
    exact = not unknown
    event_id = gold["event_id"] if gold else None
    if unknown:
        score.attributes[UNKNOWN_KEY]["fp"] += len(unknown)
        score.error("medium", "unknown_attribute", event_id=event_id, attributes=unknown)
    corrections = {c["attribute"]: c["superseded_value"] for c in (gold or {}).get("corrections", [])}
    unobservable = set((gold or {}).get("unobservable", []))
    for key in sorted(set(gold_attrs) | set(pred_attrs)):
        in_gold, in_pred = key in gold_attrs, key in pred_attrs
        severity = "high" if key in HIGH_SEVERITY_ATTRIBUTES else "medium"
        if in_gold:
            score.gold_attributes += 1
            score.high_risk_gold[key] += 1
        if in_gold and in_pred and pred_attrs[key] is not INVALID and pred_attrs[key] == gold_attrs[key]:
            score.attributes[key]["tp"] += 1
            score.gold_attributes_predicted += 1
            continue
        exact = False
        if in_gold and in_pred:
            score.attributes[key]["fp"] += 1
            score.attributes[key]["fn"] += 1
            score.gold_attributes_predicted += 1
            value = "<invalid>" if pred_attrs[key] is INVALID else pred_attrs[key]
            if key in corrections and value == corrections[key]:
                score.counts["superseded_value_used"] += 1
            _risk_attribute(score, key, "wrong")
            if pred is not None and gold is not None:
                score.error(severity, "wrong_value", event_id=event_id, attribute=key, gold=gold_attrs[key], predicted=value)
        elif in_gold:
            score.attributes[key]["fn"] += 1
            _risk_attribute(score, key, "missing")
            if pred is not None:
                score.error("medium", "missing_value", event_id=event_id, attribute=key, gold=gold_attrs[key])
        else:
            score.attributes[key]["fp"] += 1
            _risk_attribute(score, key, "unsupported")
            if gold is not None:
                # Stated nowhere in the text: an unsupported inference (the subset the generator knew is counted too).
                score.counts["unsupported_inference"] += 1
                if key in unobservable:
                    score.counts["unsupported_unobservable"] += 1
                score.error(severity, "unsupported_inference", event_id=event_id, attribute=key, predicted="<invalid>" if pred_attrs[key] is INVALID else pred_attrs[key])
    return exact


def _score_evidence(score: DocScore, gold: dict, pred: dict):
    for key in sorted(set(gold.get("evidence", {})) | set(pred["evidence"])):
        gold_spans = [(s["start"], s["end"]) for s in gold.get("evidence", {}).get(key, [])]
        pred_spans = pred["evidence"].get(key, [])
        predicted = bool(pred_spans) or pred["invalid_evidence"].get(key, 0) > 0  # an invalid span is a wrong span
        if gold_spans and pred_spans and _overlaps(pred_spans, gold_spans):
            score.evidence["tp"] += 1
        else:
            if gold_spans:
                score.evidence["fn"] += 1
            if predicted:
                score.evidence["fp"] += 1
            if gold_spans and predicted:
                score.error("low", "evidence_mismatch", event_id=gold["event_id"], attribute=key)


def score_doc(doc: dict, prediction: dict | None) -> DocScore:
    score = DocScore(doc)
    gold_events = doc.get("events", [])
    distractors = doc.get("distractors", [])
    score.counts["negated_gold"] = sum(1 for g in gold_events if g["status"] == "negated")
    score.counts["distractors"] = len(distractors)
    outcome, message = prediction_outcome(prediction)
    predicted: list[dict] = []
    predicted_relations: list[dict] = []
    if outcome == "ok":
        try:
            predicted, counts, predicted_relations = parse_events(prediction.get("raw"), len(doc["text"]))
            score.counts.update(counts)
        except OutputError as error:
            outcome, message = error.kind, str(error)
    score.outcome, score.message = outcome, message
    if outcome != "ok":
        score.error("medium", outcome, message=message)
    valid = [p for p in predicted if not p["invalid"]]
    for p in predicted:
        if p["invalid"]:
            score.events["_invalid"]["fp"] += 1
            score.strict["_invalid"]["fp"] += 1
            score.exact["_invalid"]["fp"] += 1
            score.error("medium", "invalid_event", index=p["index"])
    weights = [[_weight(g, p) for p in valid] for g in gold_events]
    pairs = assign(weights)
    matched_gold = {i for i, _ in pairs}
    matched_pred = {j for _, j in pairs}
    for i, j in pairs:
        gold, pred = gold_events[i], valid[j]
        score.events[gold["type"]]["tp"] += 1
        score.status[(gold["status"], pred["status"])] += 1
        status_ok = gold["status"] == pred["status"]
        score.strict[gold["type"]]["tp" if status_ok else "fn"] += 1
        if not status_ok:
            score.strict[gold["type"]]["fp"] += 1
            high = pred["status"] == "actual"
            if gold["status"] == "negated" and high:
                score.high_risk["negation_to_actual"]["wrong"] += 1
            score.error("high" if high else "medium", "status", event_id=gold["event_id"], gold=gold["status"], predicted=pred["status"])
        exact = _score_attributes(score, gold, pred) and status_ok
        score.exact[gold["type"]]["tp" if exact else "fn"] += 1
        if not exact:
            score.exact[gold["type"]]["fp"] += 1
        _score_evidence(score, gold, pred)
    for i, gold in enumerate(gold_events):
        if i in matched_gold:
            continue
        for counter in (score.events, score.strict, score.exact):
            counter[gold["type"]]["fn"] += 1
        _score_attributes(score, gold, None)
        score.evidence["fn"] += len(gold.get("evidence", {}))
        if outcome == "ok":
            score.error("medium", "missed_event", event_id=gold["event_id"], type=gold["type"], status=gold["status"])
    hit_distractors: set[int] = set()
    for j, pred in enumerate(valid):
        if j in matched_pred:
            continue
        for counter in (score.events, score.strict, score.exact):
            counter[pred["type"]]["fp"] += 1
        _score_attributes(score, None, pred)
        score.evidence["fp"] += sum(1 for key, spans in pred["evidence"].items() if spans or pred["invalid_evidence"].get(key, 0))
        spans = _pred_spans(pred)
        other = [index for index, d in enumerate(distractors) if d["type"] == pred["type"] and (_overlaps(spans, [(d["span"]["start"], d["span"]["end"])]) or (ANCHOR.get(d["type"]) and pred["attributes"].get(ANCHOR[d["type"]]) == norm_text(d.get("anchor"))))]
        if other:
            score.counts["other_person"] += 1
            # One high-risk error per distractor (the rate's denominator); every such prediction is still counted above.
            if other[0] not in hit_distractors:
                hit_distractors.add(other[0])
                score.high_risk["other_person"]["wrong"] += 1
            score.error("high", "other_person_event", index=pred["index"], type=pred["type"])
        elif any(weights[i][j] is not None for i in matched_gold):
            score.counts["duplicates"] += 1
            score.error("medium", "duplicate_event", index=pred["index"], type=pred["type"])
        else:
            score.counts["hallucinated"] += 1
            score.error("medium", "hallucinated_event", index=pred["index"], type=pred["type"], status=pred["status"])
    if outcome == "ok" and not valid and gold_events:
        score.counts["empty_outputs"] += 1
    _score_relations(score, doc, gold_events, valid, pairs, predicted_relations)
    return score


def _score_relations(score: DocScore, doc: dict, gold_events: list[dict], valid: list[dict], pairs: list[tuple[int, int]], predicted: list[dict]):
    """A predicted relation is a TP when its type is equal and its head and tail are the predicted events matched to the
    gold head and tail; each gold relation is used once. Invalid references were counted while parsing (FP here too)."""
    gold_of = {valid[j]["index"]: gold_events[i]["event_id"] for i, j in pairs}
    remaining = Counter((r["type"], r["head"], r["tail"]) for r in doc.get("relations", []))
    score.relation_gold = sum(remaining.values())
    invalid = score.counts["invalid_relations"]
    score.relations["fp"] += invalid
    if invalid:
        score.error("medium", "invalid_relation", count=invalid)
    for relation in predicted:
        key = (relation["type"], gold_of.get(relation["head"]), gold_of.get(relation["tail"]))
        if remaining[key] > 0:
            remaining[key] -= 1
            score.relations["tp"] += 1
        else:
            score.relations["fp"] += 1
            score.error("medium", "wrong_relation", type=relation["type"], head=relation["head"], tail=relation["tail"], matched_head=key[1], matched_tail=key[2])
    for (type_, head, tail), n in sorted(remaining.items()):
        if n > 0:
            score.relations["fn"] += n
            score.error("medium", "missed_relation", type=type_, head=head, tail=tail, count=n)


def relations_table(scores: list[DocScore]) -> dict:
    """Relation P/R/F1 (micro). Without relation gold in the series the scores are null: not covered (predicted and
    invalid relations are still counted)."""
    total = Counter()
    for score in scores:
        total.update(score.relations)
    gold = sum(score.relation_gold for score in scores)
    return {"gold_relations": gold, "predicted_relations": total["tp"] + total["fp"], "invalid_references": sum(score.counts["invalid_relations"] for score in scores),
            "micro": prf(total["tp"], total["fp"], total["fn"]) if gold else None,
            "note": None if gold else "not covered: no relation gold in this series"}


def _sum(scores: list[DocScore], field: str) -> dict[str, Counter]:
    total: dict[str, Counter] = defaultdict(Counter)
    for score in scores:
        for name, counter in getattr(score, field).items():
            total[name].update(counter)
    return total


def high_risk_table(scores: list[DocScore]) -> dict:
    gold = Counter()
    risk: dict[str, Counter] = defaultdict(Counter)
    for score in scores:
        gold.update(score.high_risk_gold)
        for category, counter in score.high_risk.items():
            risk[category].update(counter)
    cases = {category: sum(gold[key] for key in keys) for category, keys in HIGH_RISK_ATTRIBUTES.items()}
    cases["negation_to_actual"] = sum(score.counts["negated_gold"] for score in scores)
    cases["other_person"] = sum(score.counts["distractors"] for score in scores)
    table = {}
    for category in ("amount", "inventory", "negation_to_actual", "other_person", "date"):
        errors = sum(risk[category].values())
        # Errors on gold cases (wrong/missing) give the rate; unsupported values have no gold case and are listed apart.
        on_cases = risk[category]["wrong"] + risk[category]["missing"]
        table[category] = {"gold_cases": cases[category], "errors": errors, "by_kind": dict(sorted(risk[category].items())),
                           "error_rate": on_cases / cases[category] if cases[category] else None,
                           "note": None if cases[category] else "not covered: no gold case in this series"}
    return table


def aggregate(scores: list[DocScore]) -> dict:
    counts = Counter()
    for score in scores:
        counts.update(score.counts)
    outcomes = Counter(score.outcome for score in scores)
    status = Counter()
    for score in scores:
        status.update(score.status)
    matched = sum(status.values())
    severity = Counter(error["severity"] for score in scores for error in score.errors)
    gold_attributes = sum(score.gold_attributes for score in scores)
    phenomena = defaultdict(list)
    for score in scores:
        for tag in score.phenomena:
            phenomena[tag].append(score)
    relations = relations_table(scores)
    by_phenomenon = {tag: {"docs": len(group), "events": counter_prf(_sum(group, "events"))["micro"], "events_strict": counter_prf(_sum(group, "strict"))["micro"], "attributes": counter_prf(_sum(group, "attributes"))["micro"]} for tag, group in sorted(phenomena.items())}
    return {
        "docs": len(scores),
        "outcomes": dict(sorted(outcomes.items())),
        "events": counter_prf(_sum(scores, "events")),
        "events_strict": counter_prf(_sum(scores, "strict")),
        "exact": counter_prf(_sum(scores, "exact")),
        "attributes": counter_prf(_sum(scores, "attributes")),
        "evidence": prf(*(sum(score.evidence[k] for score in scores) for k in ("tp", "fp", "fn"))),
        "status": {"matched_events": matched, "accuracy": sum(n for (g, p), n in status.items() if g == p) / matched if matched else None,
                   "confusion": {f"{g}->{p}": n for (g, p), n in sorted(status.items())}},
        "counts": {key: counts[key] for key in ("invalid_events", "invalid_values", "unknown_attributes", "invalid_evidence", "invalid_relations", "duplicates", "hallucinated", "other_person", "unsupported_inference", "unsupported_unobservable", "superseded_value_used", "empty_outputs")},
        "coverage": {"valid_output_rate": outcomes["ok"] / len(scores) if scores else None, "gold_attributes": gold_attributes,
                     "gold_attributes_predicted": sum(score.gold_attributes_predicted for score in scores),
                     "attribute_coverage": sum(score.gold_attributes_predicted for score in scores) / gold_attributes if gold_attributes else None},
        "severity": {key: severity[key] for key in ("high", "medium", "low")},
        "high_risk": high_risk_table(scores),
        "relations": relations,
        "phenomena": by_phenomenon,
        "unevaluated": (["relation evidence: gold spans exist, predicted relations carry none and are not scored on them"] if relations["gold_relations"] else ["linking/relations: no relation gold in this series"]) + ["factuality beyond status (hedges, reported speech): no gold"],
    }


def detail(score: DocScore) -> dict:
    return {"doc_id": score.doc_id, "split": score.split, "data_kind": score.data_kind, "phenomena": score.phenomena, "outcome": score.outcome, "message": score.message, "errors": score.errors}


def score(docs: list[dict], predictions: dict[str, dict]) -> tuple[dict, list[dict]]:
    """Aggregate LP score of `docs` and per-doc details. Docs without a prediction count as failures."""
    scores = [score_doc(doc, predictions.get(doc["doc_id"])) for doc in docs]
    result = aggregate(scores)
    result.update(runtime_summary([predictions.get(doc["doc_id"]) for doc in docs]))
    return result, [detail(s) for s in scores]
