# Architecture

## Request path

1. The API receives a request; `requestId`, `accessLog`, `cors` and `rateLimit` middleware run in that order.
2. Authenticated routes call `requireAuth`, which verifies the bearer token (HS256) and checks scopes.
3. Handlers call `OrderService`, which prices orders with `priceOrder` and persists them through the pool.
4. State changes publish events on the bus; the billing worker consumes `paid` and `refunded`.

## Orders

An order moves through `draft → placed → paid → shipped → delivered`. It can be cancelled before it ships
and refunded after it is paid. The allowed transitions live in `TRANSITIONS` (`orders/types.ts`).

Pricing happens twice: when a draft is created and again when it is placed, so a customer is never
charged a stale price. Coupons are percent, fixed or free shipping. Tax is computed per line after the
discount has been spread over the lines proportionally, then rounded half to even.

## Payments

`OrderService.pay` charges the total through the payment gateway with an idempotency key built from the
order id and version. Transient gateway errors (timeouts, resets, 429, 5xx) are retried up to four times.

## Billing

The billing worker keeps a double-entry ledger. An invoice books accounts receivable against revenue and
VAT payable. Periods are closed monthly; nothing can be booked into a closed period, corrections are
reversals.

## Dispatch

The dispatcher is a Go service with a priority queue and a worker pool. Failed jobs are retried with
backoff; jobs that keep failing, or fail permanently, go to the dead-letter channel.

## Routing

`crates/geo` plans delivery routes: haversine distances, a nearest-neighbour tour, then 2-opt.

## Escrow

Marketplace orders paid in tokens go through the `Escrow` contract: the buyer funds, confirms delivery to
release funds to the seller minus a fee, or disputes; an arbiter resolves disputes.
