"""JaWildText receipt_kie -> receipt gold records with the official fields kept as given.

Values stay the official strings (no normalisation in the gold; scorers normalise both sides). An empty or missing
value is `null` = unknown, never 0. Currency is not a separate official field: a symbol such as "¥" stays inside the
value strings as given, and `currency` is null (not derived) so nothing is assumed. Line items keep name/price/quantity with polygon ids. Images are written to the cache with their sha256;
passing them to a model is Phase 4.
"""
from __future__ import annotations

import hashlib
from pathlib import Path

from . import Conversion

SCHEMA = "lifepilot.eval.receipt-gold/v1"
HEADER_FIELDS = ("store_name", "store_address", "receipt_id", "date", "time", "total_amount", "tax_amount")
LINE_FIELDS = ("item_name", "item_price", "item_quantity")


def _field(value: dict | None) -> dict:
    if not value:
        return {"value": None, "polygon_ids": []}
    text = value.get("value")
    return {"value": text if isinstance(text, str) and text.strip() else None, "polygon_ids": list(value.get("polygon_ids") or [])}


def gold_from_row(row: dict) -> dict:
    fields = row.get("fields") or {}
    header = {name: _field(fields.get(name)) for name in HEADER_FIELDS}
    items = [{name: _field(item.get(name)) for name in LINE_FIELDS} for item in (fields.get("line_items") or [])]
    return {"header": header, "line_items": items, "currency": None}


def _image_suffix(data: bytes, filename: str | None) -> str:
    if data[:3] == b"\xff\xd8\xff":
        return ".jpg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return ".png"
    return Path(filename or "").suffix.lower() or ".bin"


def record_from_row(row: dict, entry: dict, image_dir: Path | None) -> dict:
    image = row.get("image") or {}
    data = image.get("bytes") if isinstance(image, dict) else None
    image_info = None
    if data:
        digest = hashlib.sha256(data).hexdigest()
        image_info = {"sha256": digest, "path": None}
        if image_dir is not None:
            image_dir.mkdir(parents=True, exist_ok=True)
            target = image_dir / f"{digest}{_image_suffix(data, row.get('filename'))}"
            if not target.exists():
                target.write_bytes(data)
            # Relative to the converted directory with "/" so the records do not depend on the clone location or OS.
            image_info["path"] = target.relative_to(image_dir.parent).as_posix()
    polygons = [dict(polygon) for polygon in (row.get("polygons") or [])]  # official polygon structs as given
    return {
        "id": row["image_id"],
        "split": "train",
        "filename": row.get("filename"),
        "image": image_info,
        "gold": gold_from_row(row),
        "polygons": polygons,
        "provenance": {"dataset": entry["id"], "revision": entry["source"]["revision"], "gold": "official human annotation", "official_split": "train (evaluation use per the card)"},
    }


def read_rows(path: Path, limit: int | None):
    """Rows of one shard in file order; with a limit only the row groups needed are read."""
    import pyarrow.parquet as pq

    handle = pq.ParquetFile(path)
    taken = 0
    for group in range(handle.num_row_groups):
        for row in handle.read_row_group(group).to_pylist():
            if limit is not None and taken >= limit:
                return
            taken += 1
            yield row


def convert(entry: dict, files: dict[str, Path], *, limit: int | None = None, image_dir: Path | None = None) -> Conversion:
    records: list[dict] = []
    failures: list[dict] = []
    unsupported: dict[str, int] = {}
    for spec in entry["source"]["files"]:
        if spec["name"] not in files:
            continue
        for index, row in enumerate(read_rows(files[spec["name"]], None if limit is None else limit - len(records))):
            try:
                record = record_from_row(row, entry, image_dir)
            except (KeyError, TypeError, ValueError) as error:
                failures.append({"file": spec["name"], "row": index, "reason": f"{type(error).__name__}: {error}"})
                continue
            extra = set((row.get("fields") or {}).keys()) - set(HEADER_FIELDS) - {"line_items"}
            for name in sorted(extra):
                unsupported[name] = unsupported.get(name, 0) + 1
            records.append(record)
        if limit is not None and len(records) >= limit:
            break
    return Conversion(SCHEMA, records, dict(sorted(unsupported.items())), failures, notes=_unique_ids(records))


def _unique_ids(records: list[dict]) -> dict:
    """The official `image_id` is not unique in the full set (three ids name two different receipts each, at revision
    627ca7e). Records of such an id get the id `<image_id>:<filename>` (filenames are unique) and keep the official one
    in `official_image_id`; unique ids stay as they are, so the fixed sample is unchanged."""
    groups: dict[str, list[dict]] = {}
    for record in records:
        groups.setdefault(record["id"], []).append(record)
    duplicated = {}
    for official, group in sorted(groups.items()):
        if len(group) < 2:
            continue
        for record in group:
            record["official_image_id"] = official
            record["id"] = f"{official}:{record['filename']}"
        duplicated[official] = [record["id"] for record in group]
    return {"duplicate_image_ids": duplicated} if duplicated else {}


def sample(conversion: Conversion, entry: dict) -> list[dict]:
    return conversion.records[: entry["fixed_sample"]["size"]]
