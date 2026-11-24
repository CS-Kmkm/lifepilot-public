"""ATUS 2025 Activity + Respondent files -> one record per TUCASEID (one respondent-day).

Only what the files state is kept: lexicon code, start/stop clock time, duration. Days of different respondents are
never joined. LifePilot area labels are a coarse mapping of the lexicon's first two digits; codes without a mapping are
counted as unsupported (the record keeps the original code). Money, stock and other attributes are not invented here.
"""
from __future__ import annotations

import csv
import io
import zipfile
from pathlib import Path

from . import Conversion, assign_split

SCHEMA = "lifepilot.eval.atus-day/v1"
# ATUS lexicon tier-1 (first two digits) -> LifePilot area. None = no LifePilot area (counted as unsupported).
TIER1_AREA = {
    "01": "personal_care", "02": "household", "03": "care", "04": "care", "05": "work", "06": "learning",
    "07": "purchase", "08": "services", "09": "household", "10": "services", "11": "food", "12": "leisure",
    "13": "exercise", "14": "religious", "15": "volunteer", "16": "phone", "18": "travel", "50": None,
}
SLEEP_CODES = {"010101", "010102"}


def _rows(path: Path, member: str) -> list[dict]:
    if path.suffix == ".zip":
        with zipfile.ZipFile(path) as archive:
            names = {Path(name).name.lower(): name for name in archive.namelist()}
            if member.lower() not in names:
                raise ValueError(f"{path.name} has no member {member}")
            text = archive.read(names[member.lower()]).decode("utf-8-sig")
    else:
        text = path.read_text(encoding="utf-8-sig")
    return list(csv.DictReader(io.StringIO(text)))


def area(code: str) -> str | None:
    if code in SLEEP_CODES:
        return "sleep"
    return TIER1_AREA.get(code[:2])


def convert(entry: dict, files: dict[str, Path]) -> Conversion:
    specs = {spec["name"]: spec for spec in entry["source"]["files"]}
    activity = _rows(files["atusact-2025.zip"], specs["atusact-2025.zip"]["member"])
    respondent = {row["TUCASEID"]: row for row in _rows(files["atusresp-2025.zip"], specs["atusresp-2025.zip"]["member"])}
    seed = entry["fixed_sample"]["seed"]
    days: dict[str, dict] = {}
    failures: list[dict] = []
    unsupported: dict[str, int] = {}
    for index, row in enumerate(activity):
        try:
            case = row["TUCASEID"].strip()
            # The 2025 file names the 6-digit lexicon code TRCODE; older layouts used TRCODEP.
            code = (row.get("TRCODE") or row["TRCODEP"]).strip().zfill(6)
            item = {
                "seq": int(row["TUACTIVITY_N"]),
                "code": code,
                "area": area(code),
                "start": row["TUSTARTTIM"].strip(),
                "stop": row["TUSTOPTIME"].strip(),
                "duration_min": int(row["TUACTDUR24"]),
            }
        except (KeyError, ValueError) as error:
            failures.append({"row": index, "reason": f"{type(error).__name__}: {error}"})
            continue
        if item["area"] is None:
            unsupported[code] = unsupported.get(code, 0) + 1
        if case not in days:
            info = respondent.get(case, {})
            days[case] = {
                "id": case,
                "split": assign_split(case, seed),
                "diary_date": info.get("TUDIARYDATE") or None,
                "diary_day": int(info["TUDIARYDAY"]) if info.get("TUDIARYDAY", "").strip().isdigit() else None,
                "activities": [],
                "provenance": {"dataset": entry["id"], "source": "BLS ATUS", "unit": "respondent-day", "synthetic_fields": []},
            }
        days[case]["activities"].append(item)
    records = []
    for case in sorted(days):
        day = days[case]
        day["activities"].sort(key=lambda item: item["seq"])
        records.append(day)
    missing_respondent = sum(1 for record in records if record["diary_date"] is None)
    if missing_respondent:
        failures.append({"row": None, "reason": f"{missing_respondent} cases have no respondent row (diary_date null, kept)"})
    return Conversion(SCHEMA, records, dict(sorted(unsupported.items())), failures)


def sample(conversion: Conversion, entry: dict) -> list[dict]:
    size = entry["fixed_sample"]["size"]
    picked: list[dict] = []
    for split in ("dev", "validation", "test"):
        picked += [record for record in conversion.records if record["split"] == split][: max(1, size * {"dev": 60, "validation": 20, "test": 20}[split] // 100)]
    return picked
