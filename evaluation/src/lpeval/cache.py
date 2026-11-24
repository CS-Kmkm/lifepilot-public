"""Raw-file cache and acquisition. Files are verified before use and never replaced silently.

- A registry sha256 is authoritative: a cached or downloaded file with another hash is an error.
- Without a registry hash (ATUS, HappyDB) the first file seen is pinned *provisionally* in the cache manifest
  (.ai/eval-data/raw/<id>/manifest.json). The pin is confirmed only after the adapter converts the file; a different
  file may replace a provisional pin (kept in `history`), never a confirmed one. To change a confirmed pin on purpose,
  delete that file's entry from the manifest.
- Downloads go to a temporary name and are moved into place only after verification.
- Offline mode never touches the network; a missing file is an error naming what to place where.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from .registry import REPO_ROOT

DATA_ROOT = Path(os.environ.get("LIFEPILOT_EVAL_DATA_DIR", REPO_ROOT / ".ai" / "eval-data"))
# A generic client name: no personal contact details are sent (owner decision 2026-11-24).
USER_AGENT = "lifepilot-eval/0.1 (+dataset registry)"


class AcquisitionError(RuntimeError):
    """A file could not be obtained or verified. `kind`: refused | unavailable | checksum | offline | blocked."""

    def __init__(self, kind: str, message: str):
        super().__init__(message)
        self.kind = kind


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def raw_dir(dataset_id: str, root: Path | None = None) -> Path:
    return (root or DATA_ROOT) / "raw" / dataset_id


def _manifest_path(dataset_id: str, root: Path | None) -> Path:
    return raw_dir(dataset_id, root) / "manifest.json"


def read_manifest(dataset_id: str, root: Path | None = None) -> dict:
    path = _manifest_path(dataset_id, root)
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {"files": {}}


def _write_manifest(dataset_id: str, manifest: dict, root: Path | None) -> None:
    path = _manifest_path(dataset_id, root)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(path)


def verify_file(dataset_id: str, spec: dict, path: Path, root: Path | None = None) -> str:
    """Checks `path` against the registry hash, else against the first recorded hash (recording it if new)."""
    actual = sha256_file(path)
    expected = spec.get("sha256")
    manifest = read_manifest(dataset_id, root)
    recorded = manifest["files"].get(spec["name"], {}).get("sha256")
    if expected and actual != expected:
        raise AcquisitionError("checksum", f"{dataset_id}/{spec['name']}: sha256 {actual} does not match the registry {expected}")
    current = manifest["files"].get(spec["name"], {})
    if recorded and actual != recorded and current.get("pinned_by") != "provisional":
        raise AcquisitionError("checksum", f"{dataset_id}/{spec['name']}: sha256 {actual} differs from the confirmed {recorded}; refusing to replace data silently (delete its entry in {_manifest_path(dataset_id, root)} to re-pin on purpose)")
    if not recorded or actual != recorded:
        history = current.get("history", []) + ([{"sha256": recorded, "replaced_at": _now()}] if recorded else [])
        manifest["files"][spec["name"]] = {"sha256": actual, "size": path.stat().st_size, "first_seen": _now(), "pinned_by": "registry" if expected else "provisional", **({"history": history} if history else {})}
        _write_manifest(dataset_id, manifest, root)
    return actual


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def confirm(dataset_id: str, names: list[str], root: Path | None = None) -> None:
    """Marks provisional pins as confirmed once the adapter has converted those files successfully."""
    manifest = read_manifest(dataset_id, root)
    changed = False
    for name in names:
        entry = manifest["files"].get(name)
        if entry and entry.get("pinned_by") == "provisional":
            entry["pinned_by"] = "first-successful-conversion"
            entry["confirmed_at"] = _now()
            changed = True
    if changed:
        _write_manifest(dataset_id, manifest, root)


def _download(url: str, target: Path, timeout: float = 60.0) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    tmp = target.with_name(target.name + ".part")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response, tmp.open("wb") as out:
            shutil.copyfileobj(response, out, 1 << 20)
    except urllib.error.HTTPError as error:
        tmp.unlink(missing_ok=True)
        kind = "refused" if error.code in (401, 403, 429) else "unavailable"
        raise AcquisitionError(kind, f"{url}: HTTP {error.code}") from error
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        tmp.unlink(missing_ok=True)
        raise AcquisitionError("unavailable", f"{url}: {error}") from error
    tmp.replace(target)


def _hf_download(source: dict, spec: dict, target_dir: Path) -> Path:
    from huggingface_hub import hf_hub_download  # imported lazily: tests and offline runs need no hub client
    from huggingface_hub.errors import HfHubHTTPError

    try:
        path = hf_hub_download(repo_id=source["repo"], repo_type="dataset", filename=spec["name"], revision=source["revision"], local_dir=target_dir, token=False)  # anonymous, as the registry states
    except HfHubHTTPError as error:
        status = getattr(error.response, "status_code", None)
        raise AcquisitionError("refused" if status in (401, 403, 429) else "unavailable", f"{source['repo']}@{source['revision']}/{spec['name']}: {error}") from error
    except OSError as error:
        raise AcquisitionError("unavailable", f"{source['repo']}/{spec['name']}: {error}") from error
    return Path(path)


def acquire(entry: dict, spec: dict, *, offline: bool, root: Path | None = None) -> Path:
    """Returns a verified local path for one source file, downloading it unless offline or already cached."""
    dataset_id = entry["id"]
    if not entry["usage"]["allowed"]:
        raise AcquisitionError("blocked", f"{dataset_id}: usage not allowed ({entry['usage'].get('blocked_reason', 'see registry')})")
    directory = raw_dir(dataset_id, root)
    directory.mkdir(parents=True, exist_ok=True)
    local = directory / spec["name"]
    if local.exists():
        verify_file(dataset_id, spec, local, root)
        return local
    if offline:
        raise AcquisitionError("offline", f"{dataset_id}: {spec['name']} is not cached at {local} and --offline forbids downloading")
    source = entry["source"]
    if source["type"] == "huggingface":
        downloaded = _hf_download(source, spec, directory)
        if downloaded.resolve() != local.resolve():
            local.parent.mkdir(parents=True, exist_ok=True)
            downloaded.replace(local)
    else:
        try:
            _download(spec["url"], local)
        except AcquisitionError as error:
            if error.kind == "refused":
                raise AcquisitionError("refused", f"{error}. {entry['acquisition']} Expected file: {local}") from error
            raise
    try:
        verify_file(dataset_id, spec, local, root)
    except AcquisitionError:
        quarantine = local.with_name(local.name + ".rejected")
        local.replace(quarantine)
        raise
    return local
