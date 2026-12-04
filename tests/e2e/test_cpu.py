"""cpu.py: top parsing and the summary numbers."""

from __future__ import annotations

import cpu

TOP = """Processes: 1 total
PID    %CPU
123    41.2
Processes: 1 total
PID    %CPU
123    10.0
Processes: 1 total
PID    %CPU
123    20.5
"""


def test_parse_top_skips_the_first_sample():
    assert cpu.parse_top(TOP) == [10.0, 20.5]


def test_parse_top_without_samples_is_empty():
    assert cpu.parse_top("top: pid not found\n") == []


def test_summary_mean_p95_max():
    s = cpu.summarize([float(n) for n in range(1, 101)])
    assert s == {"samples": 100, "mean": 50.5, "p95": 95.0, "max": 100.0}
    assert cpu.summarize([3.0]) == {"samples": 1, "mean": 3.0, "p95": 3.0, "max": 3.0}
