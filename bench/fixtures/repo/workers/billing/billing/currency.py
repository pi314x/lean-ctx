"""Money and currency conversion with explicit rounding rules."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import ROUND_HALF_EVEN, Decimal
from typing import Mapping

# ISO 4217 minor units for the currencies we bill in.
MINOR_UNITS: dict[str, int] = {"EUR": 2, "USD": 2, "GBP": 2, "JPY": 0, "CHF": 2, "KWD": 3}


class CurrencyError(ValueError):
    pass


@dataclass(frozen=True)
class Money:
    amount: Decimal
    currency: str

    def __post_init__(self) -> None:
        if self.currency not in MINOR_UNITS:
            raise CurrencyError(f"unsupported currency {self.currency}")

    def __add__(self, other: "Money") -> "Money":
        self._same_currency(other)
        return Money(self.amount + other.amount, self.currency)

    def __sub__(self, other: "Money") -> "Money":
        self._same_currency(other)
        return Money(self.amount - other.amount, self.currency)

    def _same_currency(self, other: "Money") -> None:
        if other.currency != self.currency:
            raise CurrencyError(f"cannot combine {self.currency} and {other.currency}")

    def to_minor(self) -> int:
        """Integer minor units (cents), rounded half to even."""
        return int(quantize(self.amount, self.currency) * (10 ** MINOR_UNITS[self.currency]))


def quantize(amount: Decimal, currency: str) -> Decimal:
    """Rounds to the currency's minor unit using banker's rounding."""
    exponent = Decimal(1).scaleb(-MINOR_UNITS[currency])
    return amount.quantize(exponent, rounding=ROUND_HALF_EVEN)


class RateTable:
    """Exchange rates against a base currency, with cross rates derived through the base."""

    def __init__(self, base: str, rates: Mapping[str, Decimal]):
        self.base = base
        self._rates = {base: Decimal(1), **{k: Decimal(v) for k, v in rates.items()}}

    def rate(self, source: str, target: str) -> Decimal:
        try:
            return self._rates[target] / self._rates[source]
        except KeyError as missing:
            raise CurrencyError(f"no rate for {missing.args[0]}") from None

    def convert(self, money: Money, target: str) -> Money:
        """Converts and rounds once, at the end, to the target's minor unit."""
        if money.currency == target:
            return money
        converted = money.amount * self.rate(money.currency, target)
        return Money(quantize(converted, target), target)


def allocate(total: Money, weights: list[int]) -> list[Money]:
    """Splits an amount by weights without losing a cent: remainders go to the largest weights first."""
    if not weights or sum(weights) <= 0:
        raise CurrencyError("weights must be positive")
    minor = total.to_minor()
    unit = Decimal(1).scaleb(-MINOR_UNITS[total.currency])
    shares = [minor * w // sum(weights) for w in weights]
    remainder = minor - sum(shares)
    order = sorted(range(len(weights)), key=lambda i: -weights[i])
    for i in order[:remainder]:
        shares[i] += 1
    return [Money(Decimal(s) * unit, total.currency) for s in shares]
