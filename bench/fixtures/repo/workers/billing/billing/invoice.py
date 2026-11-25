"""Invoice generation: numbering, line totals, VAT breakdown and rendering to text."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date, timedelta
from decimal import Decimal
from typing import Iterable

from .currency import Money, quantize
from .ledger import Ledger

INVOICE_NUMBER = re.compile(r"^INV-(\d{4})-(\d{6})$")
DEFAULT_PAYMENT_TERMS_DAYS = 14


class InvoiceError(Exception):
    pass


@dataclass
class InvoiceLine:
    description: str
    quantity: int
    unit_price: Money
    vat_rate: Decimal

    @property
    def net(self) -> Money:
        return Money(self.unit_price.amount * self.quantity, self.unit_price.currency)

    @property
    def vat(self) -> Money:
        return Money(quantize(self.net.amount * self.vat_rate, self.unit_price.currency), self.unit_price.currency)


@dataclass
class Invoice:
    number: str
    customer_id: str
    issued_on: date
    lines: list[InvoiceLine] = field(default_factory=list)
    payment_terms_days: int = DEFAULT_PAYMENT_TERMS_DAYS
    notes: str = ""

    @property
    def currency(self) -> str:
        if not self.lines:
            raise InvoiceError("an invoice needs at least one line")
        return self.lines[0].unit_price.currency

    @property
    def due_on(self) -> date:
        return self.issued_on + timedelta(days=self.payment_terms_days)

    def net_total(self) -> Money:
        total = Money(Decimal(0), self.currency)
        for line in self.lines:
            total = total + line.net
        return total

    def vat_breakdown(self) -> dict[Decimal, Money]:
        """VAT grouped by rate, as required on EU invoices."""
        groups: dict[Decimal, Money] = {}
        for line in self.lines:
            current = groups.get(line.vat_rate, Money(Decimal(0), self.currency))
            groups[line.vat_rate] = current + line.vat
        return groups

    def gross_total(self) -> Money:
        total = self.net_total()
        for vat in self.vat_breakdown().values():
            total = total + vat
        return total


class InvoiceNumberer:
    """Gapless, per-year invoice numbers: INV-2024-000001, INV-2024-000002, ..."""

    def __init__(self, last_issued: str | None = None):
        self._year: int | None = None
        self._counter = 0
        if last_issued is not None:
            match = INVOICE_NUMBER.match(last_issued)
            if match is None:
                raise InvoiceError(f"bad invoice number {last_issued}")
            self._year, self._counter = int(match.group(1)), int(match.group(2))

    def next(self, today: date) -> str:
        if self._year != today.year:
            self._year, self._counter = today.year, 0
        self._counter += 1
        return f"INV-{self._year}-{self._counter:06d}"


def generate_invoice(numberer: InvoiceNumberer, customer_id: str, lines: Iterable[InvoiceLine], today: date, ledger: Ledger | None = None) -> Invoice:
    """Creates an invoice and, when a ledger is given, books receivable against revenue and VAT."""
    invoice = Invoice(number=numberer.next(today), customer_id=customer_id, issued_on=today, lines=list(lines))
    if invoice.gross_total().amount <= 0:
        raise InvoiceError("invoice total must be positive")
    if ledger is not None:
        ledger.transfer(f"{invoice.number}-net", "1100", "4000", invoice.net_total(), f"invoice {invoice.number}", reference=f"{invoice.number}:net")
        vat_total = invoice.gross_total() - invoice.net_total()
        if vat_total.amount > 0:
            ledger.transfer(f"{invoice.number}-vat", "1100", "2100", vat_total, f"VAT {invoice.number}", reference=f"{invoice.number}:vat")
    return invoice


def render_text(invoice: Invoice) -> str:
    """Plain-text rendering used for e-mails and the PDF template."""
    rows = [f"Invoice {invoice.number}", f"Customer {invoice.customer_id}", f"Issued {invoice.issued_on:%Y-%m-%d}, due {invoice.due_on:%Y-%m-%d}", ""]
    for line in invoice.lines:
        rows.append(f"{line.quantity:>4} x {line.description:<40} {line.net.amount:>10} {invoice.currency}")
    rows.append("")
    rows.append(f"{'Net':<47} {invoice.net_total().amount:>10}")
    for rate, vat in sorted(invoice.vat_breakdown().items()):
        rows.append(f"{'VAT ' + str(rate * 100) + '%':<47} {vat.amount:>10}")
    rows.append(f"{'Total':<47} {invoice.gross_total().amount:>10}")
    if invoice.notes:
        rows.extend(["", invoice.notes])
    return "\n".join(rows)
