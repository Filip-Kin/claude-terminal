#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy"]
# ///
"""Fit what each model's output costs against the WEEKLY (7d) limit.

    uv run analysis/weekly-fit.py [--db PATH] [--from ISO] [--to ISO] [--step 4]
                                  [--min-out 3] [--ref MODEL]

Sibling of subscription-fit.py and plan-capacity.py, which use the 5-hour window. The API
stopped reporting that window on 2026-10-31, so this one uses seven_day_util.

Method: walk subscription_samples in time order. A drop in seven_day_util is a limit reset
and starts a new segment base. A segment closes each time utilisation has risen by at least
--step points since the base (the API reports whole percent, so small steps are mostly
rounding). Each segment gives the utilisation increment and the output tokens per model on
the shared plan (positive differences of the cumulative per_model_output). Non-negative
least squares then solves

    delta_util = sum_m c_m * output_m   (output in millions)

for every model with at least --min-out million output inside the range. Other models are
listed as "not fitted" and take no part in the fit. The 5-95 ranges come from 400 bootstrap
resamples of the segments (seed 1). Weights are c_m / c_ref. Only segments that lie fully
inside --from .. --to are used. Times without an offset are UTC. The database is opened
read-only.

Result as at 2026-12-25, range 2026-11-18 to 2026-12-21T07:00Z (before the 2x promo),
with Sonnet 5.5 = 1:

    Opus 5.5    2.0   (1.7 - 2.5)
    Fable 5.2   3.2   (2.6 - 4.0)
    Haiku 5.5   0.10  (0.05 - 0.18)

A promo period (2x usage 2026-12-22 to 2027-01-04) must be fitted as its own range. Never
fit one range across the start or end of a promo.
"""
import argparse
import datetime as dt
import json
import sqlite3
from collections import Counter

import numpy as np
from scipy.optimize import nnls

DEFAULT_DB = "/var/lib/claude-terminal/usage.db"
BOOTSTRAPS = 400
SEED = 1

# (start ms, end ms, delta util, output tokens per model)
Segment = tuple[int, int, float, dict[str, int]]


# #region Arguments
def iso_ms(text: str) -> float:
    t = dt.datetime.fromisoformat(text)
    if t.tzinfo is None:
        t = t.replace(tzinfo=dt.UTC)
    return t.timestamp() * 1000


def parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Fit per-model cost against the weekly limit.")
    ap.add_argument("--db", default=DEFAULT_DB, help="usage database")
    ap.add_argument("--from", dest="start", type=iso_ms, default=float("-inf"), help="ISO time")
    ap.add_argument("--to", dest="end", type=iso_ms, default=float("inf"), help="ISO time")
    ap.add_argument("--step", type=float, default=4, help="utilisation points per segment")
    ap.add_argument("--min-out", type=float, default=3, help="million output needed to fit a model")
    ap.add_argument("--ref", help="reference model id (default: the fitted Sonnet with most output)")
    return ap.parse_args()
# #endregion


# #region Segments
def load_segments(db: str, step: float) -> list[Segment]:
    # All samples are walked, not only the range, so segment bases do not move with --from.
    # NULL-window rows are SDK blanks with util 0; kept, they read as a reset (plan-capacity.py).
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    rows = con.execute(
        "select ts, seven_day_util, per_model_output from subscription_samples "
        "where seven_day_util is not null and seven_day_window is not null "
        "and per_model_output is not null order by ts")
    segments: list[Segment] = []
    base: tuple[int, float, dict[str, int]] | None = None
    prev_util = 0.0
    for ts, util, raw in rows:
        output: dict[str, int] = json.loads(raw)
        if base is None or util < prev_util:
            base = (ts, util, output)
        elif util - base[1] >= step:
            delta = {m: v - base[2].get(m, 0) for m, v in output.items()}
            segments.append((base[0], ts, util - base[1], {m: v for m, v in delta.items() if v > 0}))
            base = (ts, util, output)
        prev_util = util
    con.close()
    return segments
# #endregion


# #region Fit and report
def span(values: np.ndarray) -> str:
    finite = values[np.isfinite(values)]
    if not finite.size:
        return "-"
    lo, hi = np.percentile(finite, [5, 95])
    return f"{lo:.2f} - {hi:.2f}"


def utc(ms: int) -> str:
    return dt.datetime.fromtimestamp(ms / 1000, dt.UTC).strftime("%Y-%m-%d %H:%MZ")


def main() -> None:
    args = parse_args()
    segments = [s for s in load_segments(args.db, args.step)
                if s[0] >= args.start and s[1] <= args.end]
    if not segments:
        raise SystemExit("No segments in range")

    totals: Counter[str] = Counter()
    for seg in segments:
        totals.update(seg[3])
    models = [m for m, v in totals.most_common() if v >= args.min_out * 1e6]
    if not models:
        raise SystemExit(f"No model with {args.min_out:g}M output in range")

    if args.ref:
        ref = args.ref
        if ref not in models:
            raise SystemExit(f"Reference model not fitted: {ref}")
    else:
        ref = next((m for m in models if "sonnet" in m), None)
        if ref is None:
            raise SystemExit("No fitted Sonnet model; set --ref")

    x = np.array([[s[3].get(m, 0) / 1e6 for m in models] for s in segments])
    y = np.array([s[2] for s in segments])
    coef = nnls(x, y)[0]

    rng = np.random.default_rng(SEED)
    samples = []
    for _ in range(BOOTSTRAPS):
        i = rng.integers(0, len(segments), len(segments))
        samples.append(nnls(x[i], y[i])[0])
    boot = np.array(samples)

    r = models.index(ref)
    with np.errstate(divide="ignore", invalid="ignore"):
        rel = np.where(boot[:, [r]] > 0, boot / boot[:, [r]], np.nan)

    print(f"{utc(segments[0][0])} to {utc(segments[-1][1])}: "
          f"{len(segments)} segments, {y.sum():.0f} points, reference {ref}")
    print(f"{'model':28s} {'output M':>9s} {'pts/M':>7s} {'5-95':>13s} {'weight':>7s} {'5-95':>13s}")
    for j, m in enumerate(models):
        weight = f"{coef[j] / coef[r]:.2f}" if coef[r] > 0 else "-"
        print(f"{m:28s} {totals[m] / 1e6:9.1f} {coef[j]:7.2f} {span(boot[:, j]):>13s} "
              f"{weight:>7s} {span(rel[:, j]):>13s}")

    rest = [(m, v) for m, v in totals.most_common() if m not in models]
    if rest:
        detail = ", ".join(f"{m} {v / 1e6:.1f}M" for m, v in rest)
        print(f"not fitted: {sum(v for _, v in rest) / 1e6:.1f}M ({detail})")
# #endregion


if __name__ == "__main__":
    main()
