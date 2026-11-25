from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest

from billing.currency import Money
from billing.ledger import DEFAULT_CHART, JournalEntry, Ledger, LedgerError, Posting


@pytest.fixture
def ledger() -> Ledger:
    return Ledger(DEFAULT_CHART)


def test_transfer_moves_balance(ledger: Ledger) -> None:
    ledger.transfer("e1", "1000", "4000", Money(Decimal("10.00"), "EUR"), "sale")
    assert ledger.balance("1000") == Decimal("10.00")
    assert ledger.balance("4000") == Decimal("10.00")


def test_unbalanced_entry_is_rejected(ledger: Ledger) -> None:
    entry = JournalEntry("e2", "bad", [Posting("1000", debit=Decimal("5")), Posting("4000", credit=Decimal("4"))])
    with pytest.raises(LedgerError):
        ledger.post(entry)


def test_reference_makes_posting_idempotent(ledger: Ledger) -> None:
    money = Money(Decimal("3.00"), "EUR")
    assert ledger.transfer("e3", "1000", "4000", money, "sale", reference="order-1") is True
    assert ledger.transfer("e4", "1000", "4000", money, "sale", reference="order-1") is False
    assert ledger.balance("1000") == Decimal("3.00")


def test_closed_period_refuses_backdated_entries(ledger: Ledger) -> None:
    now = datetime.now(timezone.utc)
    ledger.close_period(now)
    entry = JournalEntry("e5", "late", [Posting("1000", debit=Decimal("1")), Posting("4000", credit=Decimal("1"))], booked_at=now - timedelta(days=1))
    with pytest.raises(LedgerError, match="period closed"):
        ledger.post(entry)


def test_reverse_restores_balances(ledger: Ledger) -> None:
    ledger.transfer("e6", "1000", "4000", Money(Decimal("7.50"), "EUR"), "sale")
    ledger.reverse("e6", "customer cancelled")
    assert ledger.balance("1000") == Decimal("0")
    assert sum(ledger.trial_balance().values()) == Decimal("0")
