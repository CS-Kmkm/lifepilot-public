"""Synthetic look-alike fixtures built at test time. They copy only the *format* of each dataset (column names, nesting,
annotation syntax); every value is invented here. No original dataset content is committed or downloaded by tests."""
from __future__ import annotations

import copy
import csv
import io
import json
import sys
import zipfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from lpeval import registry  # noqa: E402


@pytest.fixture
def entries() -> list[dict]:
    loaded = copy.deepcopy(registry.load())
    # The pin/conversion tests use ATUS as the example of a source without registry hashes (how it was before the
    # owner's download pinned them); test_committed_atus_hashes_are_enforced covers the committed pins.
    for file_spec in registry.find(loaded, "atus-2025")["source"]["files"]:
        file_spec["sha256"] = None
    return loaded


@pytest.fixture
def entry(entries):
    return lambda dataset_id: registry.find(entries, dataset_id)


def _csv(rows: list[dict]) -> str:
    out = io.StringIO()
    fields = list(dict.fromkeys(key for row in rows for key in row))  # union, so a row may use an older column name
    writer = csv.DictWriter(out, fieldnames=fields, lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return out.getvalue()


@pytest.fixture
def atus_files(tmp_path) -> dict[str, Path]:
    activity = [
        {"TUCASEID": "20250101000001", "TUACTIVITY_N": "2", "TRCODE": "110101", "TUSTARTTIM": "07:00:00", "TUSTOPTIME": "07:30:00", "TUACTDUR24": "30"},
        {"TUCASEID": "20250101000001", "TUACTIVITY_N": "1", "TRCODE": "10101", "TUSTARTTIM": "04:00:00", "TUSTOPTIME": "07:00:00", "TUACTDUR24": "180"},
        {"TUCASEID": "20250101000001", "TUACTIVITY_N": "3", "TRCODE": "500101", "TUSTARTTIM": "07:30:00", "TUSTOPTIME": "08:00:00", "TUACTDUR24": "30"},
        {"TUCASEID": "20250101000002", "TUACTIVITY_N": "1", "TRCODE": "050101", "TUSTARTTIM": "09:00:00", "TUSTOPTIME": "17:00:00", "TUACTDUR24": "480"},
        {"TUCASEID": "20250101000002", "TUACTIVITY_N": "2", "TRCODE": "130124", "TUSTARTTIM": "17:00:00", "TUSTOPTIME": "18:00:00", "TUACTDUR24": "not-a-number"},
        {"TUCASEID": "20250101000003", "TUACTIVITY_N": "1", "TRCODEP": "070101", "TUSTARTTIM": "10:00:00", "TUSTOPTIME": "10:20:00", "TUACTDUR24": "20"},
    ]
    respondent = [
        {"TUCASEID": "20250101000001", "TUDIARYDATE": "20250105", "TUDIARYDAY": "1"},
        {"TUCASEID": "20250101000002", "TUDIARYDATE": "20250106", "TUDIARYDAY": "2"},
    ]
    paths = {}
    for name, member, rows in (("atusact-2025.zip", "atusact_2025.dat", activity), ("atusresp-2025.zip", "atusresp_2025.dat", respondent)):
        path = tmp_path / name
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr(member, _csv(rows))
        paths[name] = path
    return paths


@pytest.fixture
def massive_files(tmp_path) -> dict[str, Path]:
    import pyarrow as pa
    import pyarrow.parquet as pq

    rows = {
        "train": [
            {"id": "1", "partition": "train", "intent": 3, "utt": "明日の朝七時に起こして", "annot_utt": "[date : 明日] の [timeofday : 朝] [time : 七時] に起こして"},
            {"id": "2", "partition": "train", "intent": 5, "utt": "ジャズをかけて", "annot_utt": "[music_genre : ジャズ] をかけて"},
        ],
        "validation": [{"id": "3", "partition": "dev", "intent": 1, "utt": "音を消して", "annot_utt": "音を消して"}],
        "test": [
            {"id": "4", "partition": "test", "intent": 2, "utt": "コーヒーを二杯", "annot_utt": "[drink_type : コーヒー] を二杯"},
            {"id": "5", "partition": "test", "intent": 2, "utt": "合わない", "annot_utt": "[date : 今日] は合わない"},
        ],
    }
    paths = {}
    for split, items in rows.items():
        path = tmp_path / f"{split}.parquet"
        pq.write_table(pa.Table.from_pylist(items), path)
        paths[f"ja-JP/{split}/0000.parquet"] = path
    return paths


PNG = b"\x89PNG\r\n\x1a\n" + b"synthetic"


@pytest.fixture
def receipt_file(tmp_path) -> Path:
    import pyarrow as pa
    import pyarrow.parquet as pq

    def field(value, ids=("p1",)):
        return {"value": value, "polygon_ids": list(ids)}

    rows = []
    for index in range(3):
        rows.append({
            "subset": "receipt_kie", "image_id": f"r{index}", "filename": f"r{index}.png",
            "polygons": [{"polygon_id": "p1", "polygon": [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0]], "text": "架空商店", "direction": "horizontal"}],
            "question": None, "answer": None, "evidence": [], "tool": None, "writer_id": None,
            "fields": {
                "store_name": field("架空商店"), "store_address": field(""), "receipt_id": field(None, ()),
                "date": field("2026/11/24"), "time": field("10:00"), "total_amount": field("¥1,080" if index else ""), "tax_amount": field("80"),
                "line_items": [{"item_name": field("りんご"), "item_price": field("500"), "item_quantity": field("2")}],
            },
            "image": {"bytes": PNG + bytes([index]), "path": None},
        })
    path = tmp_path / "train-00000-of-00008.parquet"
    pq.write_table(pa.Table.from_pylist(rows), path, row_group_size=2)
    return path


@pytest.fixture
def happydb_file(tmp_path) -> Path:
    path = tmp_path / "cleaned_hm.csv"
    path.write_text(_csv([
        {"hmid": "1", "wid": "w1", "cleaned_hm": "I cooked dinner with a friend."},
        {"hmid": "2", "wid": "w2", "cleaned_hm": "  Finished a run.  "},
    ]), encoding="utf-8")
    return path


@pytest.fixture
def write_json():
    return lambda path, value: Path(path).write_text(json.dumps(value), encoding="utf-8")
