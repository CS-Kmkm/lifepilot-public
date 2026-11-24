"""Shared parts of the IE scorers (#229 A05): output parsing, value normalization, one-to-one assignment, P/R/F1,
latency and cost summaries. Every scorer counts a failed, missing or unparseable prediction in its denominator."""
from __future__ import annotations

import json
import math
import re
import unicodedata
from collections import Counter
from datetime import date

PREDICTION_SCHEMA = "lifepilot.eval.ie-prediction/v1"
OUTPUT_SCHEMA = "lifepilot.eval.ie-output/v2"  # v1 plus the optional `relations` (#240); v1 outputs score the same
SCORE_SCHEMA = "lifepilot.eval.ie-score/v1"
DETAIL_SCHEMA = "lifepilot.eval.ie-detail/v1"

_FENCE = re.compile(r"```(?:json)?\s*\n?(.*?)\n?```", re.DOTALL)


class OutputError(Exception):
    """A prediction that cannot be scored as output: `kind` is parse_failure or schema_failure."""

    def __init__(self, kind: str, message: str):
        super().__init__(message)
        self.kind = kind


def parse_json_output(raw) -> object:
    """The JSON value of a system's text output: the whole text, or the first fenced ```json block. Raises parse_failure."""
    if not isinstance(raw, str):
        raise OutputError("parse_failure", f"output is {type(raw).__name__}, not text")
    text = raw.strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    match = _FENCE.search(text)
    if match:
        try:
            return json.loads(match.group(1).strip())
        except json.JSONDecodeError as error:
            raise OutputError("parse_failure", f"fenced block is not JSON: {error.msg}") from None
    raise OutputError("parse_failure", "output is not JSON")


def norm_text(value) -> str | None:
    """NFKC, trimmed, inner whitespace collapsed. None when the value is not a string."""
    if not isinstance(value, str):
        return None
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", value)).strip()


def norm_date(value) -> str | None:
    text = norm_text(value)
    if text is None or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        return None
    try:
        date.fromisoformat(text)
    except ValueError:
        return None
    return text


def norm_time(value) -> str | None:
    text = norm_text(value)
    match = re.fullmatch(r"(\d{1,2}):(\d{2})", text or "")
    if not match or int(match.group(1)) > 23 or int(match.group(2)) > 59:
        return None
    return f"{int(match.group(1)):02d}:{match.group(2)}"


def norm_number(value):
    """int/float, or a numeric string without `,` `¥` `円` and spaces. Integral values become int. None if not numeric."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = value
    else:
        text = norm_text(value)
        if text is None:
            return None
        text = re.sub(r"[,¥円\s]", "", text)
        if not re.fullmatch(r"-?\d+(\.\d+)?", text):
            return None
        number = float(text)
    if isinstance(number, float) and (math.isnan(number) or math.isinf(number)):
        return None
    return int(number) if float(number).is_integer() else float(number)


def prf(tp: int, fp: int, fn: int) -> dict:
    """Precision/recall/F1 with counts. A ratio whose denominator is 0 is null (not 0, not 1)."""
    return {
        "tp": tp, "fp": fp, "fn": fn,
        "precision": tp / (tp + fp) if tp + fp else None,
        "recall": tp / (tp + fn) if tp + fn else None,
        "f1": 2 * tp / (2 * tp + fp + fn) if tp + fp + fn else None,
    }


def macro(per_class: dict[str, dict]) -> dict:
    """Unweighted mean over classes whose F1 is defined (a class that occurs in gold or predictions). Pseudo-classes
    (`_invalid`, `_unknown`: predictions of no type/key) stay in micro and by_class, not in macro."""
    defined = {name: value for name, value in per_class.items() if value["f1"] is not None and not name.startswith("_")}
    mean = lambda key: (sum(value[key] for value in defined.values() if value[key] is not None) / n) if (n := sum(1 for value in defined.values() if value[key] is not None)) else None  # noqa: E731
    return {"classes": sorted(defined), "precision": mean("precision"), "recall": mean("recall"), "f1": mean("f1")}


def counter_prf(counts: dict[str, Counter]) -> dict:
    """{class: Counter(tp, fp, fn)} -> {micro, macro, by_class}."""
    by_class = {name: prf(c["tp"], c["fp"], c["fn"]) for name, c in sorted(counts.items())}
    total = Counter()
    for c in counts.values():
        total.update(c)
    return {"micro": prf(total["tp"], total["fp"], total["fn"]), "macro": macro(by_class), "by_class": by_class}


def assign(weights: list[list[float | None]]) -> list[tuple[int, int]]:
    """Maximum-weight one-to-one assignment (Hungarian, O(n^3)); None = not allowed. Deterministic for equal input."""
    rows = len(weights)
    cols = len(weights[0]) if rows else 0
    if not rows or not cols:
        return []
    n = max(rows, cols)
    # Minimise cost = -weight; disallowed and padding cells cost 0, i.e. the same as leaving both sides unmatched.
    cost = [[-(weights[i][j] or 0) if i < rows and j < cols and weights[i][j] is not None else 0.0 for j in range(n)] for i in range(n)]
    u, v, p, way = [0.0] * (n + 1), [0.0] * (n + 1), [0] * (n + 1), [0] * (n + 1)
    for i in range(1, n + 1):
        p[0], j0 = i, 0
        minv, used = [math.inf] * (n + 1), [False] * (n + 1)
        while True:
            used[j0] = True
            i0, delta, j1 = p[j0], math.inf, 0
            for j in range(1, n + 1):
                if not used[j]:
                    current = cost[i0 - 1][j - 1] - u[i0] - v[j]
                    if current < minv[j]:
                        minv[j], way[j] = current, j0
                    if minv[j] < delta:
                        delta, j1 = minv[j], j
            for j in range(n + 1):
                if used[j]:
                    u[p[j]] += delta
                    v[j] -= delta
                else:
                    minv[j] -= delta
            j0 = j1
            if p[j0] == 0:
                break
        while j0:
            j1 = way[j0]
            p[j0] = p[j1]
            j0 = j1
    pairs = [(p[j] - 1, j - 1) for j in range(1, n + 1) if p[j] and p[j] - 1 < rows and j - 1 < cols]
    return sorted((i, j) for i, j in pairs if weights[i][j] is not None)


def nearest_rank(values: list[float], q: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    return ordered[max(0, math.ceil(q * len(ordered)) - 1)]


def runtime_summary(predictions: list[dict | None]) -> dict:
    """Latency p50/p95 over predictions that carry one; cost summed only when every prediction knows its cost."""
    latencies = [p["latency_ms"] for p in predictions if p and isinstance(p.get("latency_ms"), (int, float))]
    costs = [p.get("cost_usd") if p else None for p in predictions]
    known = [c for c in costs if isinstance(c, (int, float))]
    return {
        "latency_ms": {"p50": nearest_rank(latencies, 0.5), "p95": nearest_rank(latencies, 0.95), "with_value": len(latencies), "without_value": len(predictions) - len(latencies)},
        "cost_usd": {"total": sum(known) if predictions and len(known) == len(predictions) else None, "known": len(known), "unknown": len(predictions) - len(known)},
    }


def prediction_outcome(prediction: dict | None) -> tuple[str, str | None]:
    """ok / missing_prediction / system_error, with the message. Parse and schema failures are decided by the scorer."""
    if prediction is None:
        return "missing_prediction", "no prediction line for this doc"
    if prediction.get("error"):
        error = prediction["error"]
        return "system_error", f"{error.get('kind', 'error')}: {error.get('message', '')}" if isinstance(error, dict) else str(error)
    return "ok", None
