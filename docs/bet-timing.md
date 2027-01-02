# Bet timing

Run from the backend source checkout with dependencies installed. The command uses the configured Redis instance and reads only the private metrics list. It makes no player requests. The first argument selects 1–120 newest non-empty windows, default 10.

```sh
npm run --silent metrics:bets -- 5
npm run --silent metrics:bets -- 120 --json
```

Each API process pushes a summary to `game-api:bet-timing:v1` every 30 seconds if it saw completed or aborted bet requests. Redis keeps the newest 120 entries, expiring the list after an hour without new entries. The UTC time is the flush time. Multiple instances can contribute concurrent windows. Idle periods, restarts and Redis outages can cause gaps. Do not use these counters to reconcile funds.

The group is game and outcome. A fresh HTTP success is `accepted`. A completed idempotency replay is `replayed`. `aborted` ends at the premature HTTP close and does not establish whether the bet committed. Other groups are `rejected`, `error` and `closed`. Only fixed labels and numeric distributions are stored.

Each group counts all requests in the window, sampling up to the latest 1,024. Each field has its own sample count `n`, p50, p95, p99 and maximum in milliseconds. Percentiles use nearest rank and are rounded to one decimal. Never subtract, add or average separate percentiles to infer another distribution.

| Field | Meaning |
|---|---|
| total | Express timing middleware through server response finish or early connection close. Excludes device, proxy and player network delay. |
| wallet | Union of intervals awaiting this request's wallet client promises, including retries, lookups and reversals. Background sync is excluded. |
| service | Total minus wallet, per request. Includes queues, event loop, DB, Redis and locks, including time blocked by earlier requests from the same player. This measures elapsed time including time spent waiting. |
| entry | Middleware, authentication, validation and initial player checks |
| requestLock | Greedy serializes requests per player. The other games serialize by request key here. |
| replayCheck, preflight | Greedy's early replay check, then wallet context, deadline and exposure checks |
| journal, confirmation | Debit intent and confirmation on the game service |
| playerLock | Post-debit serialization for the other three games |
| beginTx | Transaction invocation to callback entry, including connection acquisition, BEGIN and scheduling |
| dbPlayerLock, idempotency, roundCheck | Advisory lock, receipt reservation or replay, then shared round barrier and option check |
| write, endTx, retry | Local bet and ledger work, transaction completion including rollback, and retry delay |
| compensation, response | Failed-bet reconciliation and final cleanup including lock release |
| remaining | Signed deadline headroom at the rejecting database check. Negative means past the deadline. This field is not a latency. |

A `closed` group is split by gate and reason. `preflight` is before debit, `recheck` follows recovery lookup, `afterDebit` is the final guard with a prepaid debit (possibly recovered), and `transaction` is the guard without one. Reasons distinguish a missing row, a different active round, inactive status, missing deadline, elapsed time or the configured pre-debit margin. Inactive status takes precedence over an elapsed deadline. The measurement identifies where rejection occurred. It cannot establish the time of the player's tap or the reason for a slow network.
