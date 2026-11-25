# Shipyard

Shipyard is a small order-fulfilment platform used as a benchmark fixture. It is deliberately polyglot.

| Component | Language | Path |
|---|---|---|
| Order API | TypeScript | `services/api` |
| Billing worker | Python | `workers/billing` |
| Dispatcher | Go | `services/dispatcher` |
| Route planning | Rust | `crates/geo` |
| Inventory | Java | `services/inventory` |
| Notifications | C# | `services/notify` |
| Escrow contract | Solidity | `contracts` |

## Running locally

```bash
cd services/api && npm install && npm test
cd workers/billing && pytest
cd services/dispatcher && go test ./...
cd crates/geo && cargo test
```

The API needs `JWT_SECRET` (32+ characters). Everything else has defaults; see `config/default.yaml`.

## Conventions

- Money is always integer minor units (cents) in TypeScript and `Decimal` in Python. Never floats.
- Every state change of an order goes through `OrderService.transition`, which enforces the allowed
  transitions and optimistic locking.
- Retries use exponential backoff with jitter everywhere (`withRetry`, `Backoff.Delay`, `RetryPolicy`).

## Layout

```
services/api/src/auth      tokens, sessions, login throttling
services/api/src/http      router and middleware (rate limiting, CORS, auth)
services/api/src/orders    order lifecycle and pricing
workers/billing/billing    ledger, invoices, currency, scheduler
```
