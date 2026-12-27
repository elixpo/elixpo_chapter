"""Per-run circuit breaker: stop calling the model once a run looks like a runaway.

The token budget caps spend. The breaker also stops a run that makes too many
calls, or sends the same request again and again (a retry or no-progress loop),
even while it is still under budget. Limits come from config/doctor.yaml; a limit
of 0 is off. An open breaker raises CircuitOpen, a BudgetExceeded, so squads
treat it like an exhausted budget and stop instead of retrying.
"""

from __future__ import annotations

from collections import Counter
from typing import Any

from rtk.budget import BudgetExceeded


class CircuitOpen(BudgetExceeded):
    """The run hit a circuit-breaker limit; no further model calls are made."""


class CircuitBreaker:
    def __init__(self, *, max_run_tokens: int = 0, max_calls: int = 0, max_repeats: int = 0):
        self.max_run_tokens = int(max_run_tokens)
        self.max_calls = int(max_calls)
        self.max_repeats = int(max_repeats)
        self.tokens = 0
        self.calls = 0
        self.seen: Counter[str] = Counter()

    @classmethod
    def from_config(cls, config: dict[str, Any] | None) -> CircuitBreaker:
        limits = config or {}
        return cls(
            max_run_tokens=limits.get("max_run_tokens", 0),
            max_calls=limits.get("max_calls", 0),
            max_repeats=limits.get("max_repeats", 0),
        )

    def check(self, fingerprint: str) -> None:
        if self.max_calls and self.calls >= self.max_calls:
            raise CircuitOpen(f"circuit open: {self.calls} model calls reached the limit of {self.max_calls}")
        if self.max_run_tokens and self.tokens >= self.max_run_tokens:
            raise CircuitOpen(f"circuit open: {self.tokens} tokens reached the run limit of {self.max_run_tokens}")
        if self.max_repeats and self.seen[fingerprint] >= self.max_repeats:
            raise CircuitOpen(
                f"circuit open: request {fingerprint} was already sent {self.seen[fingerprint]} times"
            )

    def record(self, fingerprint: str, tokens: int) -> None:
        self.calls += 1
        self.tokens += max(0, int(tokens))
        self.seen[fingerprint] += 1
