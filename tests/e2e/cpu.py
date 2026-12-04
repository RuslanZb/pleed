#!/usr/bin/env python3
"""Sample one process's CPU once a second and print mean / p95 / max (in % of one core).

Usage: python cpu.py <pid> [--seconds 60] [--label with-extension] [--json]

Use it on the browser process that renders the Meet tab, once with the pleed extension and once
without, during the same kind of call; the difference of the means is the extension's cost
(target < 5 % of one core). Finding the PID: docs/testing.md, Step 7.
macOS uses `top` (its %CPU is the share over the last second); Linux reads /proc.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import statistics
import subprocess
import sys
import time
from pathlib import Path


def parse_top(output: str) -> list[float]:
    """%CPU of every sample after the first (the first one is the average since the process began)."""
    samples: list[float] = []
    lines = iter(output.splitlines())
    for line in lines:
        if line.split()[:2] == ["PID", "%CPU"]:
            row = next(lines, "").split()
            if len(row) >= 2:
                samples.append(float(row[1].replace(",", ".")))
    return samples[1:]


def sample_darwin(pid: int, seconds: int) -> list[float]:
    result = subprocess.run(
        ["top", "-l", str(seconds + 1), "-s", "1", "-pid", str(pid), "-stats", "pid,cpu"],
        capture_output=True, text=True, check=False, timeout=seconds + 30,
    )  # fmt: skip
    samples = parse_top(result.stdout)
    if not samples:
        raise SystemExit(f"cpu: no samples for pid {pid} (does it exist?) {result.stderr.strip()}")
    return samples


def _cpu_ticks(pid: int) -> int:
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return int(fields[11]) + int(fields[12])  # utime + stime


def sample_linux(pid: int, seconds: int) -> list[float]:
    hz = os.sysconf("SC_CLK_TCK")
    samples = []
    last = _cpu_ticks(pid)
    for _ in range(seconds):
        time.sleep(1)
        now = _cpu_ticks(pid)
        samples.append(100.0 * (now - last) / hz)
        last = now
    return samples


def summarize(samples: list[float]) -> dict[str, float | int]:
    ordered = sorted(samples)
    rank = max(0, math.ceil(0.95 * len(ordered)) - 1)  # nearest rank
    return {
        "samples": len(samples),
        "mean": round(statistics.fmean(samples), 2),
        "p95": round(ordered[rank], 2),
        "max": round(ordered[-1], 2),
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Sample a process's CPU: mean / p95 / max in % of one core.")
    ap.add_argument("pid", type=int)
    ap.add_argument("--seconds", type=int, default=60)
    ap.add_argument("--label", default="")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)
    if args.seconds < 1:
        ap.error("--seconds must be at least 1")
    try:
        samples = sample_darwin(args.pid, args.seconds) if sys.platform == "darwin" else sample_linux(args.pid, args.seconds)
    except (OSError, IndexError, ValueError) as exc:
        print(f"cpu: cannot sample pid {args.pid}: {exc}", file=sys.stderr)
        return 1
    result = summarize(samples) | {"pid": args.pid, "label": args.label}
    if args.json:
        print(json.dumps(result))
    else:
        label = f" [{args.label}]" if args.label else ""
        print(
            f"pid {args.pid}{label}, {result['samples']} s: mean {result['mean']} %, "
            f"p95 {result['p95']} %, max {result['max']} % of one core"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
