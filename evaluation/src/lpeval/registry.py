"""Loads and validates evaluation/registry/datasets.json. A malformed entry is an error, never skipped."""
from __future__ import annotations

import json
from pathlib import Path

from . import REGISTRY_SCHEMA

EVALUATION_ROOT = Path(__file__).resolve().parents[2]
REPO_ROOT = EVALUATION_ROOT.parent
REGISTRY_PATH = EVALUATION_ROOT / "registry" / "datasets.json"

REQUIRED = ("id", "title", "data_kind", "version", "url", "source", "license", "label_provenance", "usage", "acquisition", "splits", "adapter", "fixed_sample")
DATA_KINDS = {"public", "semi-synthetic", "synthetic", "mock"}


class RegistryError(ValueError):
    pass


def validate(registry: dict) -> list[dict]:
    if registry.get("schema") != REGISTRY_SCHEMA:
        raise RegistryError(f"registry schema must be {REGISTRY_SCHEMA}")
    seen: set[str] = set()
    entries = registry.get("datasets")
    if not isinstance(entries, list) or not entries:
        raise RegistryError("registry has no datasets")
    for entry in entries:
        missing = [key for key in REQUIRED if key not in entry]
        if missing:
            raise RegistryError(f"{entry.get('id', '?')}: missing {', '.join(missing)}")
        if entry["id"] in seen:
            raise RegistryError(f"duplicate dataset id {entry['id']}")
        seen.add(entry["id"])
        if entry["data_kind"] not in DATA_KINDS:
            raise RegistryError(f"{entry['id']}: unknown data_kind {entry['data_kind']}")
        source = entry["source"]
        if source.get("type") not in {"http", "huggingface"}:
            raise RegistryError(f"{entry['id']}: unknown source type {source.get('type')}")
        if source["type"] == "huggingface" and not source.get("revision"):
            raise RegistryError(f"{entry['id']}: a Hugging Face source must pin a revision")
        if not source.get("files"):
            raise RegistryError(f"{entry['id']}: no source files")
        usage = entry["usage"]
        if not isinstance(usage.get("allowed"), bool):
            raise RegistryError(f"{entry['id']}: usage.allowed must be true or false")
        if usage.get("external_inference") not in {"not-approved", "approved"}:
            raise RegistryError(f"{entry['id']}: usage.external_inference must be not-approved or approved")
        if usage["allowed"] and not entry["license"].get("verified"):
            raise RegistryError(f"{entry['id']}: usage allowed without a verified license")
        for key in ("name", "version"):
            if not entry["adapter"].get(key):
                raise RegistryError(f"{entry['id']}: adapter.{key} missing")
    return entries


def load(path: Path = REGISTRY_PATH) -> list[dict]:
    return validate(json.loads(path.read_text(encoding="utf-8")))


def find(entries: list[dict], dataset_id: str) -> dict:
    for entry in entries:
        if entry["id"] == dataset_id:
            return entry
    raise RegistryError(f"unknown dataset {dataset_id}; known: {', '.join(e['id'] for e in entries)}")
