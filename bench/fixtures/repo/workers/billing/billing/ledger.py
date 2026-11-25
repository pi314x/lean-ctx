"""Double-entry ledger for the billing worker.

Every movement of money is a journal entry with balanced debit and credit postings.
Balances are derived from postings, never stored directly.
"""

from __future__ import annotations

import threading
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
from enum import Enum
from typing import Iterable, Iterator

from .currency import Money, quantize


class AccountType(Enum):
    ASSET = "asset"
    LIABILITY = "liability"
    REVENUE = "revenue"
    EXPENSE = "expense"
    EQUITY = "equity"


NORMAL_DEBIT = {AccountType.ASSET, AccountType.EXPENSE}


class LedgerError(Exception):
    """Raised for unbalanced entries, unknown accounts and closed periods."""


@dataclass(frozen=True)
class Account:
    code: str
    name: str
    type: AccountType
    currency: str = "EUR"


@dataclass(frozen=True)
class Posting:
    account: str
    debit: Decimal = Decimal("0")
    credit: Decimal = Decimal("0")

    def signed(self, account_type: AccountType) -> Decimal:
        """Debit-positive for asset/expense accounts, credit-positive otherwise."""
        if account_type in NORMAL_DEBIT:
            return self.debit - self.credit
        return self.credit - self.debit


@dataclass
class JournalEntry:
    id: str
    description: str
    postings: list[Posting]
    booked_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    reference: str | None = None

    def is_balanced(self) -> bool:
        debit = sum((p.debit for p in self.postings), Decimal("0"))
        credit = sum((p.credit for p in self.postings), Decimal("0"))
        return debit == credit and debit > 0


class Ledger:
    """An in-memory double-entry ledger with period closing and idempotent posting."""

    def __init__(self, accounts: Iterable[Account]):
        self._accounts = {a.code: a for a in accounts}
        self._entries: list[JournalEntry] = []
        self._references: set[str] = set()
        self._closed_until: datetime | None = None
        self._lock = threading.Lock()

    def account(self, code: str) -> Account:
        try:
            return self._accounts[code]
        except KeyError:
            raise LedgerError(f"unknown account {code}") from None

    def post(self, entry: JournalEntry) -> bool:
        """Books an entry. Returns False when an entry with the same reference was already booked."""
        if not entry.is_balanced():
            raise LedgerError(f"entry {entry.id} is not balanced")
        for posting in entry.postings:
            self.account(posting.account)
            if posting.debit < 0 or posting.credit < 0:
                raise LedgerError("postings must not be negative")
        with self._lock:
            if self._closed_until is not None and entry.booked_at <= self._closed_until:
                raise LedgerError(f"period closed until {self._closed_until.isoformat()}")
            if entry.reference is not None:
                if entry.reference in self._references:
                    return False
                self._references.add(entry.reference)
            self._entries.append(entry)
        return True

    def transfer(self, entry_id: str, debit_account: str, credit_account: str, amount: Money, description: str, reference: str | None = None) -> bool:
        """Convenience for the common two-posting entry."""
        value = quantize(amount.amount, amount.currency)
        return self.post(
            JournalEntry(
                id=entry_id,
                description=description,
                postings=[Posting(debit_account, debit=value), Posting(credit_account, credit=value)],
                reference=reference,
            )
        )

    def balance(self, code: str, as_of: datetime | None = None) -> Decimal:
        """Balance of one account, optionally as of a point in time."""
        account = self.account(code)
        total = Decimal("0")
        for entry in self._entries:
            if as_of is not None and entry.booked_at > as_of:
                continue
            for posting in entry.postings:
                if posting.account == code:
                    total += posting.signed(account.type)
        return total

    def trial_balance(self) -> dict[str, Decimal]:
        """Debit-minus-credit per account. The values sum to zero when the books are consistent."""
        sums: dict[str, Decimal] = defaultdict(lambda: Decimal("0"))
        for entry in self._entries:
            for posting in entry.postings:
                sums[posting.account] += posting.debit - posting.credit
        return dict(sums)

    def close_period(self, until: datetime) -> None:
        """No entry dated on or before `until` can be booked afterwards."""
        with self._lock:
            if self._closed_until is not None and until < self._closed_until:
                raise LedgerError("cannot reopen a closed period")
            self._closed_until = until

    def entries_for(self, code: str) -> Iterator[JournalEntry]:
        for entry in self._entries:
            if any(p.account == code for p in entry.postings):
                yield entry

    def reverse(self, entry_id: str, reason: str) -> JournalEntry:
        """Books the mirror image of an entry; entries are never deleted."""
        original = next((e for e in self._entries if e.id == entry_id), None)
        if original is None:
            raise LedgerError(f"no entry {entry_id}")
        mirror = JournalEntry(
            id=f"{entry_id}-rev",
            description=f"reversal of {entry_id}: {reason}",
            postings=[Posting(p.account, debit=p.credit, credit=p.debit) for p in original.postings],
            reference=f"reversal:{entry_id}",
        )
        self.post(mirror)
        return mirror


DEFAULT_CHART = [
    Account("1000", "Cash", AccountType.ASSET),
    Account("1100", "Accounts receivable", AccountType.ASSET),
    Account("2000", "Customer deposits", AccountType.LIABILITY),
    Account("2100", "VAT payable", AccountType.LIABILITY),
    Account("4000", "Sales revenue", AccountType.REVENUE),
    Account("5000", "Payment fees", AccountType.EXPENSE),
]
