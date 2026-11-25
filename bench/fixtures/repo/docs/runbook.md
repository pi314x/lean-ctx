# Runbook

## The API answers 429 for everyone

The rate limiter is per client (user id, else IP). Behind a proxy without `X-Forwarded-For` handling every
request looks like the proxy's IP. Check `RATE_LIMIT_PER_SEC` and `RATE_LIMIT_BURST`.

## Payments fail with "order was modified concurrently"

Two requests changed the same order; optimistic locking rejected the second. Retrying the request is safe
because payment charges are idempotent per order version.

## Database connections time out

`PoolTimeoutError` means every connection was busy for longer than `acquireTimeoutMs`. Look for slow
queries first; raising `max` only helps when the database has spare capacity.

## Dead letters pile up in the dispatcher

Check `/readyz` for `deadLetter`. A handler returning `PermanentError` skips retries. A missing handler for a
job kind sends every job of that kind straight to dead letters.

## Rotating the JWT secret

Use `KeyRing.rotate`: tokens signed with the previous secret stay valid until they expire. Remove the old
secret after the maximum token lifetime (15 minutes by default).
