"""A tiny cron-style scheduler for billing jobs (dunning, invoice runs, FX refresh)."""

from __future__ import annotations

import heapq
import logging
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Callable

log = logging.getLogger(__name__)

FIELDS = ("minute", "hour", "day", "month", "weekday")
RANGES = {"minute": (0, 59), "hour": (0, 23), "day": (1, 31), "month": (1, 12), "weekday": (0, 6)}


class CronError(ValueError):
    pass


def parse_field(text: str, name: str) -> set[int]:
    """Parses one cron field: "*", "*/15", "1-5", "1,15,30" or combinations."""
    low, high = RANGES[name]
    values: set[int] = set()
    for part in text.split(","):
        step = 1
        if "/" in part:
            part, step_text = part.split("/", 1)
            step = int(step_text)
            if step <= 0:
                raise CronError(f"bad step in {name}: {text}")
        if part == "*":
            start, end = low, high
        elif "-" in part:
            start_text, end_text = part.split("-", 1)
            start, end = int(start_text), int(end_text)
        else:
            start = end = int(part)
        if start < low or end > high or start > end:
            raise CronError(f"{name} out of range: {text}")
        values.update(range(start, end + 1, step))
    return values


@dataclass(frozen=True)
class CronExpression:
    minute: frozenset[int]
    hour: frozenset[int]
    day: frozenset[int]
    month: frozenset[int]
    weekday: frozenset[int]

    @classmethod
    def parse(cls, expression: str) -> "CronExpression":
        parts = expression.split()
        if len(parts) != 5:
            raise CronError(f"expected 5 fields, got {len(parts)}: {expression!r}")
        parsed = {name: frozenset(parse_field(text, name)) for name, text in zip(FIELDS, parts)}
        return cls(**parsed)

    def matches(self, moment: datetime) -> bool:
        return (
            moment.minute in self.minute
            and moment.hour in self.hour
            and moment.day in self.day
            and moment.month in self.month
            and moment.weekday() in self.weekday
        )

    def next_after(self, moment: datetime) -> datetime:
        """The next matching minute strictly after `moment` (searches up to a year ahead)."""
        candidate = moment.replace(second=0, microsecond=0) + timedelta(minutes=1)
        for _ in range(366 * 24 * 60):
            if self.matches(candidate):
                return candidate
            candidate += timedelta(minutes=1)
        raise CronError("no matching time within a year")


@dataclass(order=True)
class _Scheduled:
    due: datetime
    name: str = field(compare=False)
    cron: CronExpression = field(compare=False)
    job: Callable[[], None] = field(compare=False)


class Scheduler:
    """Runs jobs at cron times. A failing job is logged and rescheduled; it never stops the loop."""

    def __init__(self, clock: Callable[[], datetime] = datetime.now):
        self._clock = clock
        self._queue: list[_Scheduled] = []
        self._running = False

    def every(self, name: str, expression: str, job: Callable[[], None]) -> None:
        cron = CronExpression.parse(expression)
        heapq.heappush(self._queue, _Scheduled(cron.next_after(self._clock()), name, cron, job))

    def run_pending(self) -> int:
        """Runs every job that is due now; returns how many ran."""
        now = self._clock()
        ran = 0
        while self._queue and self._queue[0].due <= now:
            item = heapq.heappop(self._queue)
            try:
                item.job()
            except Exception:  # noqa: BLE001 - a job failure must not kill the scheduler
                log.exception("job %s failed", item.name)
            ran += 1
            heapq.heappush(self._queue, _Scheduled(item.cron.next_after(now), item.name, item.cron, item.job))
        return ran

    def run_forever(self, poll_seconds: float = 5.0) -> None:
        self._running = True
        while self._running:
            self.run_pending()
            time.sleep(poll_seconds)

    def stop(self) -> None:
        self._running = False
