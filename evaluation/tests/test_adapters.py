from __future__ import annotations

import pytest

from lpeval import schemas
from lpeval.adapters import assign_split, atus, happydb, jawildtext_receipt, massive


def test_split_is_deterministic_and_by_unit():
    assert assign_split("case-1", 229) == assign_split("case-1", 229)
    parts = [assign_split(f"case-{i}", 229) for i in range(2000)]
    share = {name: parts.count(name) / len(parts) for name in ("dev", "validation", "test")}
    assert 0.55 < share["dev"] < 0.65 and 0.15 < share["validation"] < 0.25 and 0.15 < share["test"] < 0.25


def test_atus_groups_one_respondent_day_and_keeps_failures(entry, atus_files):
    spec = entry("atus-2025")
    conversion = atus.convert(spec, atus_files)
    ids = [record["id"] for record in conversion.records]
    assert ids == ["20250101000001", "20250101000002", "20250101000003"]
    day = conversion.records[0]
    assert [item["seq"] for item in day["activities"]] == [1, 2, 3]
    assert day["activities"][0] == {"seq": 1, "code": "010101", "area": "sleep", "start": "04:00:00", "stop": "07:00:00", "duration_min": 180}
    assert day["diary_date"] == "20250105" and day["provenance"]["synthetic_fields"] == []
    # 500101 (data codes) has no LifePilot area: kept in the record, counted as unsupported.
    assert day["activities"][2]["area"] is None
    assert conversion.unsupported_labels == {"500101": 1}
    # The unparsable duration is a reported failure, not a silent drop; the case without respondent row is flagged.
    reasons = " ".join(failure["reason"] for failure in conversion.failures)
    assert "ValueError" in reasons and "no respondent row" in reasons
    assert conversion.records[2]["diary_date"] is None
    for record in conversion.records:
        assert schemas.check(atus.SCHEMA, record) == []


def test_atus_member_missing_is_an_error(entry, atus_files):
    spec = entry("atus-2025")
    spec["source"]["files"][0]["member"] = "other.dat"
    with pytest.raises(ValueError, match="no member"):
        atus.convert(spec, atus_files)


def test_massive_spans_line_up_with_spaced_annotations():
    slots = massive.parse_annotation("[date : 明日] の [timeofday : 朝] [time : 七時] に起こして", "明日の朝七時に起こして")
    assert [(slot["type"], slot["value"], slot["start"], slot["end"]) for slot in slots] == [("date", "明日", 0, 2), ("timeofday", "朝", 3, 4), ("time", "七時", 4, 6)]
    with pytest.raises(ValueError):
        massive.parse_annotation("[date : 今日] は合わない", "合わない")


def test_massive_span_is_the_bracket_position_not_the_first_occurrence():
    # 列車 occurs twice; the slot is the second one (audit finding: search placed it on the first).
    slots = massive.parse_annotation("列車 の 時刻 と [transport_type : 列車] の 番号", "列車の時刻と列車の番号")
    assert [(slot["value"], slot["start"], slot["end"]) for slot in slots] == [("列車", 6, 8)]


def test_massive_keeps_official_splits_and_counts_unsupported(entry, massive_files):
    conversion = massive.convert(entry("massive-ja-jp"), massive_files)
    assert conversion.split_counts() == {"test": 1, "train": 2, "validation": 1}
    assert conversion.unsupported_labels == {"drink_type": 1, "music_genre": 1}, "only date/time/quantity-like slots are supported"
    assert [failure["id"] for failure in conversion.failures] == ["5"]
    first = conversion.records[0]
    assert [slot["lp_type"] for slot in first["slots"]] == ["date", "time_of_day", "time"]
    for record in conversion.records:
        assert schemas.check(massive.SCHEMA, record) == []


def test_receipt_gold_keeps_official_fields_unknowns_and_images(entry, receipt_file, tmp_path):
    spec = entry("jawildtext-receipt-kie")
    files = {spec["source"]["files"][0]["name"]: receipt_file}
    conversion = jawildtext_receipt.convert(spec, files, limit=2, image_dir=tmp_path / "images")
    assert [record["id"] for record in conversion.records] == ["r0", "r1"]
    gold = conversion.records[0]["gold"]
    assert gold["currency"] is None
    assert gold["header"]["store_address"]["value"] is None, "an empty official value is unknown, not ''"
    assert gold["header"]["total_amount"]["value"] is None
    assert conversion.records[1]["gold"]["header"]["total_amount"]["value"] == "¥1,080"
    assert gold["line_items"] == [{"item_name": {"value": "りんご", "polygon_ids": ["p1"]}, "item_price": {"value": "500", "polygon_ids": ["p1"]}, "item_quantity": {"value": "2", "polygon_ids": ["p1"]}}]
    image = conversion.records[0]["image"]
    assert image["path"] == f"images/{image['sha256']}.png", "relative POSIX path, independent of the clone location"
    assert conversion.records[0]["polygons"][0]["direction"] == "horizontal", "official polygon structs kept as given"
    for record in conversion.records:
        assert schemas.check(jawildtext_receipt.SCHEMA, record) == []
    assert len(jawildtext_receipt.convert(spec, files).records) == 3
    assert conversion.notes == {}


def test_receipt_duplicate_official_ids_become_unique(entry, tmp_path):
    import pyarrow as pa
    import pyarrow.parquet as pq

    field = lambda value: {"value": value, "polygon_ids": []}  # noqa: E731
    rows = [{"subset": "receipt_kie", "image_id": image_id, "filename": filename, "polygons": [],
             "fields": {**{name: field(None) for name in ("store_name", "store_address", "receipt_id", "date", "time", "total_amount", "tax_amount")}, "line_items": []},
             "image": {"bytes": bytes([index]), "path": None}} for index, (image_id, filename) in enumerate([("a", "a.jpg"), ("b", "b.jpg"), ("b", "c.jpg")])]
    path = tmp_path / "train-00000-of-00008.parquet"
    pq.write_table(pa.Table.from_pylist(rows), path)
    spec = entry("jawildtext-receipt-kie")
    conversion = jawildtext_receipt.convert(spec, {spec["source"]["files"][0]["name"]: path})
    assert [record["id"] for record in conversion.records] == ["a", "b:b.jpg", "b:c.jpg"]
    assert [record.get("official_image_id") for record in conversion.records] == [None, "b", "b"]
    assert conversion.notes == {"duplicate_image_ids": {"b": ["b:b.jpg", "b:c.jpg"]}}


def test_happydb_has_no_gold(entry, happydb_file):
    conversion = happydb.convert(entry("happydb"), {"cleaned_hm.csv": happydb_file})
    assert [record["text"] for record in conversion.records] == ["I cooked dinner with a friend.", "Finished a run."]
    assert all(record["gold"] is None for record in conversion.records)


def test_schema_checks_catch_bad_records():
    assert schemas.check(massive.SCHEMA, {"id": "x", "split": "test", "provenance": {}, "utt": "abc", "slots": [{"type": "date", "value": "b", "start": 0, "end": 1}]})
    assert schemas.check(atus.SCHEMA, {"id": "x", "split": "nope", "provenance": {}, "activities": []})
    assert schemas.check("unknown/v1", {"id": "x", "split": "test", "provenance": {}})
