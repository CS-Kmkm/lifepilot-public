"""Golden tests of the IE scorers (#229 A05): correct, partial, wrong, malformed, empty, parse failure, duplicate, and
the high-risk cases. Every doc here is invented for the test (diary-gold/v1 shape), not taken from any dataset."""
from __future__ import annotations

import json

import pytest

from lpeval import cli, ie
from lpeval.ie import common, diary, massive, receipt

TEXT = "2101年4月1日\n10時から11時まで掃除をした。牛乳を2本買って350円だった。会議はしなかった。さっきの掃除は楽しかった。"


def span(fragment: str, nth: int = 0) -> dict:
    start = -1
    for _ in range(nth + 1):
        start = TEXT.index(fragment, start + 1)
    return {"start": start, "end": start + len(fragment)}


DATE = span("2101年4月1日")
GOLD_EVENTS = [
    {"event_id": "e1", "type": "activity", "status": "actual", "attributes": {"title": "掃除", "local_date": "2101-04-01", "start": "10:00", "end": "11:00"},
     "evidence": {"title": [span("掃除")], "local_date": [DATE], "start": [span("10時")], "end": [span("11時")]}, "mentions": [span("掃除"), span("掃除", 1)], "unobservable": ["domain"]},
    {"event_id": "e2", "type": "purchase_item", "status": "actual", "attributes": {"item": "牛乳", "quantity": 2, "unit": "本", "amount": 350, "local_date": "2101-04-01"},
     "evidence": {"item": [span("牛乳")], "quantity": [span("2本")], "unit": [span("2本")], "amount": [span("350円")], "local_date": [DATE]}, "mentions": [span("牛乳")], "unobservable": []},
    {"event_id": "e3", "type": "activity", "status": "negated", "attributes": {"title": "会議", "local_date": "2101-04-01"},
     "evidence": {"title": [span("会議")], "local_date": [DATE]}, "mentions": [span("会議")], "unobservable": ["domain", "start", "end"]},
]
DOC = {"schema": "lifepilot.eval.diary-gold/v1", "doc_id": "d1", "data_kind": "synthetic", "split": "dev", "phenomena": ["basic"], "text": TEXT, "events": GOLD_EVENTS}


def oracle_output(events=GOLD_EVENTS) -> str:
    return json.dumps({"events": [{k: e[k] for k in ("type", "status", "attributes", "evidence", "mentions")} for e in events]}, ensure_ascii=False)


def pred(raw, **extra) -> dict:
    return {"schema": common.PREDICTION_SCHEMA, "doc_id": "d1", "task": "diary", "system": {"name": "t", "version": "1", "kind": "mock"}, "raw": raw, "error": None, "latency_ms": 10, "cost_usd": None, **extra}


def run(raw, doc=DOC, **extra) -> dict:
    result, _ = diary.score([doc], {doc["doc_id"]: pred(raw, **extra)})
    return result


def event(type_, status, **attributes) -> dict:
    return {"type": type_, "status": status, "attributes": attributes}


def output(*events) -> str:
    return json.dumps({"events": list(events)}, ensure_ascii=False)


# --- diary: the required golden cases ----------------------------------------------------------------------------------
def test_correct_prediction_scores_one_everywhere():
    r = run(oracle_output())
    for key in ("events", "events_strict", "exact", "attributes"):
        assert r[key]["micro"]["f1"] == 1.0, key
    assert r["evidence"]["f1"] == 1.0
    assert r["status"]["accuracy"] == 1.0
    assert r["outcomes"] == {"ok": 1}
    assert r["severity"] == {"high": 0, "medium": 0, "low": 0}
    assert r["coverage"]["attribute_coverage"] == 1.0


def test_partial_prediction_counts_missing_events_and_values():
    r = run(output(event("activity", "actual", title="掃除", start="10:00")))
    assert (r["events"]["micro"]["tp"], r["events"]["micro"]["fp"], r["events"]["micro"]["fn"]) == (1, 0, 2)
    assert r["attributes"]["micro"]["tp"] == 2
    assert r["attributes"]["micro"]["fn"] == 9  # end + local_date of e1, all 5 of e2, both of e3
    assert r["exact"]["micro"]["tp"] == 0
    # Missed purchase: its amount and quantity/unit are high-risk misses, its date a date miss.
    assert r["high_risk"]["amount"]["by_kind"] == {"missing": 1}
    assert r["high_risk"]["inventory"]["by_kind"] == {"missing": 2}
    assert r["high_risk"]["amount"]["error_rate"] == 1.0


def test_wrong_values_are_false_positive_and_false_negative():
    events = json.loads(oracle_output())["events"]
    events[1]["attributes"]["amount"] = 530
    events[0]["attributes"]["start"] = "10:30"
    r = run(output(*events))
    assert r["attributes"]["by_class"]["amount"] == {"tp": 0, "fp": 1, "fn": 1, "precision": 0.0, "recall": 0.0, "f1": 0.0}
    assert r["events"]["micro"]["f1"] == 1.0  # still matched one-to-one (anchor title/item)
    assert r["exact"]["micro"]["tp"] == 1  # only e3 is fully equal
    assert r["high_risk"]["amount"]["by_kind"] == {"wrong": 1}
    assert r["severity"]["high"] == 1 and r["severity"]["medium"] == 1


def test_malformed_output_is_a_schema_failure_with_every_gold_missed():
    for raw in ('{"items": []}', "[]", '{"events": {}}'):
        r = run(raw)
        assert r["outcomes"] == {"schema_failure": 1}
        assert r["events"]["micro"]["fn"] == 3 and r["events"]["micro"]["recall"] == 0.0
        assert r["coverage"]["valid_output_rate"] == 0.0


def test_parse_failure_and_fenced_json():
    r = run("申し訳ありませんが抽出できません")
    assert r["outcomes"] == {"parse_failure": 1}
    assert r["events"]["micro"]["fn"] == 3
    fenced = run("結果です。\n```json\n" + oracle_output() + "\n```")
    assert fenced["events"]["micro"]["f1"] == 1.0


def test_empty_output_counts_all_gold_as_missed_and_empty_gold_with_empty_output_is_null_not_one():
    r = run('{"events": []}')
    assert r["outcomes"] == {"ok": 1}
    assert r["counts"]["empty_outputs"] == 1
    assert r["events"]["micro"]["recall"] == 0.0 and r["events"]["micro"]["precision"] is None
    empty_doc = {**DOC, "doc_id": "d1", "events": []}
    r = run('{"events": []}', doc=empty_doc)
    assert r["events"]["micro"]["f1"] is None  # nothing to find and nothing found: undefined, not perfect
    r = run(output(event("activity", "actual", title="散歩")), doc=empty_doc)
    assert r["counts"]["hallucinated"] == 1 and r["events"]["micro"]["fp"] == 1


def test_duplicate_prediction_of_one_event_is_counted_and_penalised():
    events = json.loads(oracle_output())["events"]
    duplicate = {"type": "activity", "status": "actual", "attributes": {"title": "掃除"}, "mentions": [span("掃除", 1)]}
    r = run(output(*events, duplicate))
    assert r["counts"]["duplicates"] == 1 and r["counts"]["hallucinated"] == 0
    assert r["events"]["micro"]["fp"] == 1 and r["events"]["micro"]["tp"] == 3


def test_same_type_events_are_matched_one_to_one_by_best_assignment():
    text = "散歩を30分した。散歩を10分した。"
    doc = {**DOC, "text": text, "events": [
        {"event_id": "a", "type": "activity", "status": "actual", "attributes": {"title": "散歩", "duration_minutes": 30}, "evidence": {}, "mentions": [{"start": 0, "end": 2}]},
        {"event_id": "b", "type": "activity", "status": "actual", "attributes": {"title": "散歩", "duration_minutes": 10}, "evidence": {}, "mentions": [{"start": 9, "end": 11}]},
    ]}
    # Predictions in reverse order: greedy-by-order would pair them wrongly; the assignment must not.
    r = run(output(event("activity", "actual", title="散歩", duration_minutes=10), event("activity", "actual", title="散歩", duration_minutes=30)), doc=doc)
    assert r["exact"]["micro"]["tp"] == 2
    r = run(output(event("activity", "actual", title="散歩", duration_minutes=30)), doc=doc)
    assert (r["events"]["micro"]["tp"], r["events"]["micro"]["fn"]) == (1, 1)
    assert r["attributes"]["micro"]["tp"] == 2  # matched to `a`, not to `b`


def test_negation_predicted_as_actual_is_a_high_risk_status_error():
    events = json.loads(oracle_output())["events"]
    events[2]["status"] = "actual"
    r = run(output(*events))
    assert r["events"]["micro"]["f1"] == 1.0
    assert r["events_strict"]["micro"]["tp"] == 2
    assert r["status"]["confusion"]["negated->actual"] == 1
    assert r["high_risk"]["negation_to_actual"] == {"gold_cases": 1, "errors": 1, "by_kind": {"wrong": 1}, "error_rate": 1.0, "note": None}
    assert r["severity"]["high"] == 1


def test_other_person_event_is_reported_separately_from_hallucination():
    text = "妻が洗濯をした。私は読書をした。"
    doc = {**DOC, "text": text, "events": [{"event_id": "e1", "type": "activity", "status": "actual", "attributes": {"title": "読書"}, "evidence": {"title": [{"start": 10, "end": 12}]}, "mentions": [{"start": 10, "end": 12}]}],
           "distractors": [{"kind": "other-person", "type": "activity", "anchor": "洗濯", "span": {"start": 0, "end": 7}}]}
    r = run(output(event("activity", "actual", title="洗濯"), event("activity", "actual", title="読書")), doc=doc)
    assert r["counts"]["other_person"] == 1 and r["counts"]["hallucinated"] == 0
    assert r["high_risk"]["other_person"]["error_rate"] == 1.0
    no_distractor = run('{"events": []}')
    assert no_distractor["high_risk"]["other_person"]["note"].startswith("not covered")


def test_missing_prediction_and_system_error_stay_in_the_denominator():
    result, details = diary.score([DOC, {**DOC, "doc_id": "d2"}], {"d1": pred(None, error={"kind": "timeout", "message": "30 s"})})
    assert result["outcomes"] == {"missing_prediction": 1, "system_error": 1}
    assert result["events"]["micro"]["fn"] == 6
    assert result["latency_ms"]["with_value"] == 1 and result["latency_ms"]["without_value"] == 1
    assert result["cost_usd"]["total"] is None
    assert {d["outcome"] for d in details} == {"missing_prediction", "system_error"}


def test_unknown_attribute_invalid_value_and_unsupported_inference():
    events = json.loads(oracle_output())["events"]
    events[0]["attributes"]["mood"] = "good"           # not an attribute of activity
    events[1]["attributes"]["amount"] = "三百五十円"      # does not normalize
    events[2]["attributes"]["start"] = "09:00"          # not in the text (generator knew a start: unobservable)
    r = run(output(*events))
    assert r["counts"]["unknown_attributes"] == 1
    assert r["counts"]["invalid_values"] == 1
    assert r["counts"]["unsupported_inference"] == 1 and r["counts"]["unsupported_unobservable"] == 1
    assert r["attributes"]["by_class"]["_unknown"]["fp"] == 1


def test_normalization_of_predicted_values():
    events = json.loads(oracle_output())["events"]
    events[0]["attributes"].update(start="10:00", end="11:00", title=" 掃除 ")
    events[1]["attributes"].update(amount="¥350", quantity="2", unit="本")
    r = run(output(*events))
    assert r["attributes"]["micro"]["f1"] == 1.0
    assert common.norm_time("9:05") == "09:05" and common.norm_time("25:00") is None
    assert common.norm_date("2101-02-30") is None
    assert common.norm_number("1,200円") == 1200 and common.norm_number(True) is None


def test_superseded_correction_value_is_counted():
    text = "筋トレを60分した、いや、40分だった。"
    doc = {**DOC, "text": text, "events": [{"event_id": "e1", "type": "activity", "status": "actual", "attributes": {"title": "筋トレ", "duration_minutes": 40}, "evidence": {}, "mentions": [{"start": 0, "end": 3}],
                                            "corrections": [{"attribute": "duration_minutes", "superseded_value": 60, "evidence": [{"start": 4, "end": 7}]}]}]}
    r = run(output(event("activity", "actual", title="筋トレ", duration_minutes=60)), doc=doc)
    assert r["counts"]["superseded_value_used"] == 1


def test_invalid_event_and_out_of_text_spans():
    r = run(output({"type": "meal", "status": "actual", "attributes": {}}, {"type": "activity", "status": "actual", "attributes": {"title": "掃除"}, "mentions": [{"start": 0, "end": 9999}]}))
    assert r["counts"]["invalid_events"] == 1 and r["counts"]["invalid_evidence"] == 1
    assert r["events"]["by_class"]["_invalid"]["fp"] == 1


def test_macro_leaves_out_pseudo_classes_and_invalid_spans_are_evidence_errors():
    events = json.loads(oracle_output())["events"]
    r = run(output(*events, {"type": "meal", "status": "actual", "attributes": {}}))
    assert r["events"]["macro"]["f1"] == 1.0 and r["events"]["macro"]["classes"] == ["activity", "purchase_item"]
    assert r["events"]["micro"]["fp"] == 1
    events[0]["evidence"]["start"] = [{"start": 5, "end": 99999}]
    r = run(output(*events))
    assert (r["evidence"]["fp"], r["evidence"]["fn"]) == (1, 1) and r["counts"]["invalid_evidence"] == 1


def test_other_person_rate_counts_each_distractor_once():
    text = "妻が洗濯をした。"
    doc = {**DOC, "text": text, "events": [], "distractors": [{"kind": "other-person", "type": "activity", "anchor": "洗濯", "span": {"start": 0, "end": 8}}]}
    r = run(output(event("activity", "actual", title="洗濯"), event("activity", "planned", title="洗濯")), doc=doc)
    assert r["counts"]["other_person"] == 2
    assert r["high_risk"]["other_person"]["error_rate"] == 1.0


def test_latency_percentiles_use_nearest_rank():
    assert common.nearest_rank([5, 1, 3, 2, 4], 0.5) == 3
    assert common.nearest_rank(list(range(1, 101)), 0.95) == 95
    assert common.runtime_summary([{"latency_ms": 1, "cost_usd": 0.5}, {"latency_ms": 3, "cost_usd": 0.25}])["cost_usd"]["total"] == 0.75


def test_assignment_is_optimal_not_greedy():
    assert common.assign([[10, 9], [9, None]]) == [(0, 1), (1, 0)]
    assert common.assign([[None, None]]) == []
    assert common.assign([[1], [5], [2]]) == [(1, 0)]


# --- diary relations (#240) --------------------------------------------------------------------------------------------
REL_TEXT = "2101年4月1日\n牛乳を2本買って350円だった。その牛乳で料理をした。"


def rel_span(fragment: str, nth: int = 0) -> dict:
    start = -1
    for _ in range(nth + 1):
        start = REL_TEXT.index(fragment, start + 1)
    return {"start": start, "end": start + len(fragment)}


REL_EVENTS = [
    {"event_id": "e1", "type": "purchase_item", "status": "actual", "attributes": {"item": "牛乳", "quantity": 2, "unit": "本", "amount": 350},
     "evidence": {"item": [rel_span("牛乳")], "quantity": [rel_span("2本")], "unit": [rel_span("2本")], "amount": [rel_span("350円")]}, "mentions": [rel_span("牛乳"), rel_span("牛乳", 1)], "unobservable": []},
    {"event_id": "e2", "type": "activity", "status": "actual", "attributes": {"title": "料理"}, "evidence": {"title": [rel_span("料理")]}, "mentions": [rel_span("料理")], "unobservable": ["domain"]},
]
REL_DOC = {**DOC, "doc_id": "d1", "phenomena": ["linked"], "text": REL_TEXT, "events": REL_EVENTS,
           "relations": [{"relation_id": "r1", "type": "uses", "head": "e2", "tail": "e1", "evidence": [rel_span("その牛乳")]}]}


def rel_output(relations, events=REL_EVENTS) -> str:
    value = json.loads(oracle_output(events))
    if relations is not ...:
        value["relations"] = relations
    return json.dumps(value, ensure_ascii=False)


def test_relation_correct_including_reordered_events():
    r = run(rel_output([{"type": "uses", "head": 1, "tail": 0}]), doc=REL_DOC)
    assert r["relations"]["micro"] == {"tp": 1, "fp": 0, "fn": 0, "precision": 1.0, "recall": 1.0, "f1": 1.0}
    assert r["relations"]["gold_relations"] == 1 and r["relations"]["note"] is None
    assert not any(item.startswith("linking") for item in r["unevaluated"])
    assert any(item.startswith("relation evidence") for item in r["unevaluated"])
    # Indexes point into the predicted events; the endpoints are resolved through the one-to-one event assignment.
    r = run(rel_output([{"type": "uses", "head": 0, "tail": 1}], events=REL_EVENTS[::-1]), doc=REL_DOC)
    assert r["relations"]["micro"]["f1"] == 1.0


def test_relation_partial_missing_and_duplicate():
    r = run(rel_output(...), doc=REL_DOC)
    assert r["events"]["micro"]["f1"] == 1.0
    assert (r["relations"]["micro"]["tp"], r["relations"]["micro"]["fn"], r["relations"]["micro"]["recall"], r["relations"]["micro"]["precision"]) == (0, 1, 0.0, None)
    twice = [{"type": "uses", "head": 1, "tail": 0}] * 2
    r = run(rel_output(twice), doc=REL_DOC)
    assert (r["relations"]["micro"]["tp"], r["relations"]["micro"]["fp"]) == (1, 1)


def test_relation_wrong_direction_type_or_unmatched_endpoint():
    for relations in ([{"type": "uses", "head": 0, "tail": 1}], [{"type": "bought_for", "head": 1, "tail": 0}]):
        r = run(rel_output(relations), doc=REL_DOC)
        assert (r["relations"]["micro"]["tp"], r["relations"]["micro"]["fp"], r["relations"]["micro"]["fn"]) == (0, 1, 1)
    # The head is an event that matches no gold event (hallucinated): the relation is wrong even with the right type.
    events = [*REL_EVENTS, {**REL_EVENTS[1], "attributes": {"title": "散歩"}, "evidence": {}, "mentions": []}]
    r = run(rel_output([{"type": "uses", "head": 2, "tail": 0}], events=events), doc=REL_DOC)
    assert (r["relations"]["micro"]["tp"], r["relations"]["micro"]["fp"]) == (0, 1)
    assert r["counts"]["hallucinated"] == 1


def test_relation_invalid_references_are_counted_and_wrong():
    bad = [{"type": "uses", "head": 5, "tail": 0}, {"type": "uses", "head": "1", "tail": 0}, {"type": "uses", "head": True, "tail": 0}, {"type": 3, "head": 1, "tail": 0}, "uses", {"type": "uses", "head": -1, "tail": 0}]
    r = run(rel_output(bad), doc=REL_DOC)
    assert r["counts"]["invalid_relations"] == 6 and r["relations"]["invalid_references"] == 6
    assert (r["relations"]["micro"]["tp"], r["relations"]["micro"]["fp"], r["relations"]["micro"]["fn"]) == (0, 6, 1)
    assert r["events"]["micro"]["f1"] == 1.0, "invalid relations do not invalidate the events"
    r = run(rel_output({"type": "uses"}), doc=REL_DOC)
    assert r["counts"]["invalid_relations"] == 1 and r["outcomes"] == {"ok": 1}
    assert run(rel_output(None), doc=REL_DOC)["counts"]["invalid_relations"] == 0  # null = no relations predicted


def test_relation_empty_output_and_failures_miss_the_gold():
    for raw in ('{"events": []}', "not json"):
        r = run(raw, doc=REL_DOC)
        assert (r["relations"]["micro"]["fn"], r["relations"]["micro"]["recall"]) == (1, 0.0)
    result, _ = diary.score([REL_DOC], {})
    assert result["relations"]["micro"]["fn"] == 1 and result["outcomes"] == {"missing_prediction": 1}


def test_relation_not_covered_without_relation_gold():
    r = run(oracle_output())
    assert r["relations"] == {"gold_relations": 0, "predicted_relations": 0, "invalid_references": 0, "micro": None, "note": "not covered: no relation gold in this series"}
    assert any(item.startswith("linking/relations") for item in r["unevaluated"])
    value = json.loads(oracle_output())
    value["relations"] = [{"type": "uses", "head": 0, "tail": 1}, {"type": "uses", "head": 9, "tail": 1}]
    r = run(json.dumps(value, ensure_ascii=False))
    assert r["relations"]["micro"] is None and r["relations"]["predicted_relations"] == 2 and r["relations"]["invalid_references"] == 1


# --- receipt (official port + LP mapping) ------------------------------------------------------------------------------
def receipt_record(rid="r1", **header) -> dict:
    values = {"store_name": "テスト商店", "store_address": None, "receipt_id": "0001", "date": "2101年4月1日", "time": "10:00", "total_amount": "¥1,200", "tax_amount": "¥109"} | header
    return {"id": rid, "split": "train", "gold": {"currency": None, "header": {k: {"value": v, "polygon_ids": []} for k, v in values.items()},
            "line_items": [{"item_name": {"value": "りんご", "polygon_ids": []}, "item_price": {"value": "¥200", "polygon_ids": []}, "item_quantity": {"value": "2", "polygon_ids": []}},
                           {"item_name": {"value": "みかん", "polygon_ids": []}, "item_price": {"value": "¥1,000", "polygon_ids": []}, "item_quantity": {"value": None, "polygon_ids": []}}]}}


def receipt_pred(raw, rid="r1"):
    return {rid: {"schema": common.PREDICTION_SCHEMA, "doc_id": rid, "task": "receipt", "system": {"name": "t"}, "raw": raw, "error": None, "latency_ms": None, "cost_usd": None}}


def test_receipt_official_oracle_is_one_and_follows_the_upstream_normalization():
    record = receipt_record()
    reference = receipt.official_reference(record)
    r, _ = receipt.score([record], receipt_pred(json.dumps(reference, ensure_ascii=False)))
    assert r["official"]["score"] == 1.0 and r["official"]["parse_error_count"] == 0
    assert r["official"]["field_store_address"] == 1.0  # null vs null matches (upstream compares "none")
    # Upstream normalization: NFKC, lower, ¥ and comma removed; full-width digits equal.
    assert receipt.normalize("￥１，２００") == "1200"
    assert r["lp"]["events"]["micro"]["f1"] == 1.0 and r["lp"]["unmapped_gold"] == {}


def test_receipt_official_partial_parse_failure_and_non_object():
    record = receipt_record()
    partial = {"store_name": "テスト商店", "total_amount": "1200", "line_items": [{"item_name": "りんご", "item_price": "200"}]}
    r, _ = receipt.score([record], receipt_pred("```json\n" + json.dumps(partial, ensure_ascii=False) + "\n```"))
    gold_tokens = 6 + 5  # 6 non-null scalars; line tokens: 3 + 2 (null quantity adds none)
    assert r["official"]["recall"] == pytest.approx(4 / gold_tokens)
    assert r["official"]["precision"] == 1.0
    for raw in ("no json here", "[1, 2]"):
        r, _ = receipt.score([record], receipt_pred(raw))
        assert r["official"]["parse_error_count"] == 1 and r["official"]["score"] == 0.0
        assert r["lp"]["outcomes"] == {"parse_failure": 1}


def test_receipt_non_list_line_items_are_scored_not_raised():
    record = receipt_record()
    for raw in ('{"store_name": "テスト商店", "line_items": 5}', '{"line_items": true}'):
        r, _ = receipt.score([record], receipt_pred(raw))
        assert r["official"]["parse_error_count"] == 0 and 0.0 <= r["official"]["score"] < 1.0
        assert r["lp"]["outcomes"] == {"ok": 1} and r["lp"]["events"]["micro"]["fn"] == 2


def test_receipt_line_without_a_name_still_matches_on_its_values():
    record = receipt_record()
    record["gold"]["line_items"][0]["item_name"]["value"] = None
    reference = receipt.official_reference(record)
    r, _ = receipt.score([record], receipt_pred(json.dumps(reference, ensure_ascii=False)))
    assert r["lp"]["exact"]["micro"]["f1"] == 1.0


def test_receipt_lp_mapping_counts_unmapped_gold():
    record = receipt_record()
    record["gold"]["line_items"][1]["item_price"]["value"] = "1,000-"  # not a plain yen amount
    r, _ = receipt.score([record], receipt_pred('{"line_items": []}'))
    assert r["lp"]["unmapped_gold"] == {"amount": 1}
    assert r["lp"]["events"]["micro"]["fn"] == 2
    assert receipt._yen("*95") == 95 and receipt._yen("¥110内") == 110 and receipt._yen("@100") is None
    assert receipt._quantity("2コ") == 2 and receipt._quantity("3枚") == 3 and receipt._quantity("1通") == 1 and receipt._quantity("2皿") == 2 and receipt._quantity("0.5L") is None
    for raw, amount in (("¥398軽", 398), ("¥1,280外", 1280), ("298*", 298), ("98※↓", 98), ("特  ¥198外", 198), ("¥500込", 500), ("¥300C", 300), ("ー50", -50)):
        assert receipt._yen(raw) == amount, raw


# --- receipt header LP mapping (#240) ----------------------------------------------------------------------------------
@pytest.mark.parametrize("value, expected", [
    ("2025年11月21日(金)", "2025-11-21"), ("2025年06月21日(土)", "2025-06-21"), ("2025/12/09(火)", "2025-12-09"), ("2025-12-02", "2025-12-02"),
    ("２０２５年１１月２１日（金）", "2025-11-21"), ("2025.11.3", "2025-11-03"), ("'25.04.27", "2025-04-27"), ("令和7年11月21日", "2025-11-21"),
    ("令和元年5月1日", "2019-05-01"), ("25/04/27", None), ("25年11月21日", None), ("2025/02/30", None), ("2025年11月21日 19:25", None),
    ("2025/11-21", None), ("", None), (20251121, None),
])
def test_receipt_header_dates(value, expected):
    assert receipt._header_date(value) == expected


def test_receipt_header_times_and_amounts():
    for value, expected in (("19:25", "19:25"), ("17:06:21", "17:06"), ("22時18分", "22:18"), ("7:26", "07:26"), ("19時", "19:00"), ("17時06分21秒", "17:06"), ("午後1時5分", "13:05"), ("午前12時", "00:00"), ("25:00", None), ("午後13時", None), ("夜", None)):
        assert receipt._header_time(value) == expected, value
    for value, expected in (("¥2,320", 2320), ("2,000円", 2000), ("金2,200円", 2200), ("800", 800), ("¥ 1,200", 1200), ("¥990-", 990), ("¥2,176 ¥2,176", 2176), ("金 1,000円 金 1,000円", 1000), ("¥3.890", None), ("¥1.414", None), ("177 135", None), ("¥19 ¥107", None), ("¥329)", None), ("990--", None)):
        assert receipt._header_total(value) == expected, value
    # Audit r2: a unit or mark after a space stays with its amount; several tax amounts (even equal) do not map.
    for value, expected in (("1,200 円", 1200), ("¥1,200 内", 1200), ("¥398 軽", 398), ("特 ¥298外", 298)):
        assert receipt._header_total(value) == expected, value
    for value, expected in (("¥107", 107), ("¥ 80", 80), ("¥50 ¥50", None), ("107 ¥107", None)):
        assert receipt._header_tax(value) == expected, value
    assert receipt._header_time("17時06分99秒") is None and receipt._header_time("17:06:61") is None


def header_of(result):
    return result["lp"]["header"]


def test_receipt_header_correct_partial_and_wrong():
    record = receipt_record()
    reference = receipt.official_reference(record)
    h = header_of(receipt.score([record], receipt_pred(json.dumps(reference, ensure_ascii=False)))[0])
    assert h["micro"]["f1"] == 1.0 and h["micro"]["tp"] == 5
    assert all(h["by_class"][key]["f1"] == 1.0 for key in ("store", "local_date", "time", "total", "tax"))
    assert h["unmapped_gold"] == {"store": 0, "local_date": 0, "time": 0, "total": 0, "tax": 0}
    # Other surface forms of the same values are equal after normalization.
    other_forms = {"store_name": "テスト商店 ", "date": "2101/04/01", "time": "10時00分"}
    h = header_of(receipt.score([record], receipt_pred(json.dumps(other_forms, ensure_ascii=False)))[0])
    assert (h["micro"]["tp"], h["micro"]["fp"], h["micro"]["fn"]) == (3, 0, 2)
    wrong = {**reference, "total_amount": "¥1,300", "date": "2101年4月2日"}
    r, details = receipt.score([record], receipt_pred(json.dumps(wrong, ensure_ascii=False)))
    h = header_of(r)
    assert h["by_class"]["total"] == {"tp": 0, "fp": 1, "fn": 1, "precision": 0.0, "recall": 0.0, "f1": 0.0}
    assert (h["micro"]["tp"], h["micro"]["fp"], h["micro"]["fn"]) == (3, 2, 2)
    assert {e["attribute"] for e in details[0]["lp_header_errors"]} == {"total", "local_date"}


def test_receipt_header_unmapped_values_are_counted_not_dropped():
    record = receipt_record(total_amount="¥3.890")
    pred = {**receipt.official_reference(record), "total_amount": "¥3,890", "tax_amount": "¥19 ¥90"}
    h = header_of(receipt.score([record], receipt_pred(json.dumps(pred, ensure_ascii=False)))[0])
    assert h["unmapped_gold"]["total"] == 1 and h["unmapped_predicted"]["tax"] == 1
    # An unmapped gold value is skipped on both sides: the mappable prediction is counted, not scored as a false positive.
    assert h["by_class"]["total"] == {"tp": 0, "fp": 0, "fn": 0, "precision": None, "recall": None, "f1": None}
    assert h["skipped_predicted"]["total"] == 1 and h["skipped_predicted"]["tax"] == 0
    assert h["by_class"]["tax"]["fn"] == 1  # an unmapped prediction is no answer
    h = header_of(receipt.score([record], receipt_pred(json.dumps({**pred, "total_amount": None}, ensure_ascii=False)))[0])
    assert h["skipped_predicted"]["total"] == 0 and h["by_class"]["total"]["f1"] is None


def test_receipt_header_null_gold_stays_absent_and_failures_miss_every_field():
    record = receipt_record(tax_amount=None, time=None)
    reference = receipt.official_reference(record)
    h = header_of(receipt.score([record], receipt_pred(json.dumps(reference, ensure_ascii=False)))[0])
    assert h["micro"]["f1"] == 1.0 and h["micro"]["tp"] == 3 and h["by_class"]["tax"]["f1"] is None
    h = header_of(receipt.score([record], receipt_pred(json.dumps({**reference, "tax_amount": "¥109"}, ensure_ascii=False)))[0])
    assert h["by_class"]["tax"]["fp"] == 1
    for raw in ("no json here", "{}"):
        h = header_of(receipt.score([record], receipt_pred(raw))[0])
        assert (h["micro"]["tp"], h["micro"]["fn"], h["micro"]["precision"], h["micro"]["recall"]) == (0, 3, None, 0.0)
    h = header_of(receipt.score([record], {})[0])
    assert h["micro"]["fn"] == 3


# --- MASSIVE -----------------------------------------------------------------------------------------------------------
def slot_record(rid, *slots):
    return {"id": rid, "split": "validation", "utt": "x", "slots": [{"type": t, "value": v, "lp_type": massive.LP_TYPES.get(t), "start": 0, "end": 1} for t, v in slots]}


def test_massive_official_style_and_lp_proxy_are_separate():
    records = [slot_record("m1", ("date", "金曜日"), ("place_name", "東京")), slot_record("m2")]
    preds = {"m1": {"schema": common.PREDICTION_SCHEMA, "doc_id": "m1", "task": "massive", "raw": json.dumps({"slots": [{"type": "date", "value": "金曜日"}]}, ensure_ascii=False), "error": None}}
    r, details = massive.score(records, preds)
    assert r["outcomes"] == {"missing_prediction": 1, "ok": 1}
    assert r["official_style"]["micro"]["tp"] == 1 and r["official_style"]["micro"]["fn"] == 1
    assert r["lp"]["micro"]["f1"] == 1.0 and r["lp"]["unsupported_gold"]["total"] == 1
    assert r["official_style"]["exact_match_rate"] == 0.0  # m1 misses place_name; m2 has no prediction
    assert r["lp"]["exact_match_rate"] == 0.5
    preds["m1"]["raw"] = json.dumps({"slots": [{"type": "date", "value": "金曜日"}, {"type": "time", "value": ""}, {"value": 3}]}, ensure_ascii=False)
    r, _ = massive.score(records, preds)
    assert r["invalid_slots"] == 2 and r["official_style"]["micro"]["fp"] == 2
    assert r["official_style"]["macro"]["classes"] == ["date", "place_name"]
    assert r["lp"]["exact_match_rate"] == 0.0


# --- files and CLI -----------------------------------------------------------------------------------------------------
def write_jsonl(path, records):
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records), encoding="utf-8")
    return path


def test_diary_gold_v1_and_v2_are_accepted_other_schemas_are_not(tmp_path):
    docs = [DOC, {**REL_DOC, "doc_id": "d2", "schema": "lifepilot.eval.diary-gold/v2"}]
    gold = write_jsonl(tmp_path / "gold.jsonl", docs)
    preds = write_jsonl(tmp_path / "p.jsonl", [pred(oracle_output()), {**pred(rel_output([{"type": "uses", "head": 1, "tail": 0}])), "doc_id": "d2"}])
    report, _ = ie.score_files("diary", gold, preds)
    assert report["gold"]["record_schema"] == ["lifepilot.eval.diary-gold/v1", "lifepilot.eval.diary-gold/v2"]
    assert report["series"]["synthetic/dev"]["relations"]["micro"]["f1"] == 1.0
    other = write_jsonl(tmp_path / "other.jsonl", [{**DOC, "schema": "lifepilot.eval.diary-gold/v3"}])
    with pytest.raises(ie.InputError):
        ie.score_files("diary", other, preds)


def test_answered_only_scores_error_free_predictions_and_reports_the_rest(tmp_path):
    docs = [DOC, {**DOC, "doc_id": "d2"}, {**DOC, "doc_id": "d3"}]
    gold = write_jsonl(tmp_path / "gold.jsonl", docs)
    preds = write_jsonl(tmp_path / "p.jsonl", [pred(oracle_output()), {**pred(None, error={"kind": "rate_limited", "message": "limit"}), "doc_id": "d2"}])
    full, _ = ie.score_files("diary", gold, preds)
    assert full["series"]["synthetic/dev"]["outcomes"] == {"missing_prediction": 1, "ok": 1, "system_error": 1}
    answered, _ = ie.score_files("diary", gold, preds, answered_only=True)
    assert answered["series"]["synthetic/dev"]["outcomes"] == {"ok": 1}
    assert answered["series"]["synthetic/dev"]["events"]["micro"]["f1"] == 1.0
    assert answered["answered_only"] == {"applied": True, "left_out": 2}
    assert full["answered_only"] == {"applied": False, "left_out": 0}


def test_cli_scores_series_separately_and_rejects_bad_prediction_files(tmp_path):
    docs = [DOC, {**DOC, "doc_id": "d2", "split": "validation"}, {**DOC, "doc_id": "d3", "data_kind": "semi-synthetic"}]
    gold = write_jsonl(tmp_path / "gold.jsonl", docs)
    preds = write_jsonl(tmp_path / "p.jsonl", [pred(oracle_output()), {**pred(oracle_output()), "doc_id": "zz"}])
    out, details = tmp_path / "s.json", tmp_path / "d.jsonl"
    assert cli.main(["ie", "score", "--task", "diary", "--gold", str(gold), "--predictions", str(preds), "--out", str(out), "--details", str(details)]) == 0
    report = json.loads(out.read_text(encoding="utf-8"))
    assert sorted(report["series"]) == ["semi-synthetic/dev", "synthetic/dev", "synthetic/validation"]
    assert report["series"]["synthetic/dev"]["events"]["micro"]["f1"] == 1.0
    assert report["series"]["synthetic/validation"]["outcomes"] == {"missing_prediction": 1}
    assert report["predictions"]["unknown_count"] == 1
    assert len(details.read_text(encoding="utf-8").splitlines()) == 3
    twice = write_jsonl(tmp_path / "twice.jsonl", [pred("{}"), pred("{}")])
    assert cli.main(["ie", "score", "--task", "diary", "--gold", str(gold), "--predictions", str(twice), "--out", str(out)]) == 2
    duplicated = write_jsonl(tmp_path / "dup.jsonl", [DOC, DOC])
    with pytest.raises(ie.InputError, match="not unique"):
        ie.score_files("diary", duplicated, preds)
    other_task = write_jsonl(tmp_path / "task.jsonl", [{**pred("{}"), "task": "receipt"}])
    with pytest.raises(ie.InputError):
        ie.score_files("diary", gold, other_task)
