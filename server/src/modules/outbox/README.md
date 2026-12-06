# Durable store delivery

`createOutboxModule()` is auto-discovered and starts one PostgreSQL worker in each
replica at Fastify readiness. It publishes no buyer tool or HTTP mutation route.
It uses the shared PostgreSQL schema and order-first `SKIP LOCKED` claim helper.
Expired processing is reclaimable with a higher fence; there is no retry limit,
job TTL, Redis dependency or payment capability prerequisite.

`OutboxRepository.prepare/acknowledge/retry` accept only a store-scoped financial
service context and a committed lease. They re-read authoritative rows instead
of trusting the lease payload. Event/hash, equal logical/local IDs, succeeded
attempt, paid version, external order/payment/refund, Money and existing reserve
must agree. Network calls run after SQL commits. Acknowledgment rechecks the
deadline at its final write, atomically saving the typed ack and order/reserve
outcome; a stale token cannot ack or reschedule.

- `fulfilled + committed`: delivered / paid_confirmed; commit the existing paid
  version's reserve, without touching stock or the current version.
- `cannot_fulfill + released|expired + nonblank reason`: terminal delivered /
  requires_review, retaining succeeded and paid version.
- Missing decision, outage, lost reply, malformed/foreign ack: durable retry;
  financial success remains paid_pending_business. `processed` and
  `already_processed` alone cannot establish fulfillment.
- RefundAck delivers only its refund. It cannot change purchase fulfillment.

The worker selects the **retained paid version's** integration binding via
`app.integration.execute`, including health/activation validation. A standalone
mount can use reviewed `EXECUTOR_BINDINGS_FILE` when integration is absent.
Missing/unsafe replay bindings leave work retryable. The executor owns bounded
HTTP, server credentials, durable per-step results and proven replay. It can
reuse a completed result after a local ack failure; a lost network reply requires
the store's reviewed idempotency guarantee with the original event ID/payload.

`enqueueEvent(client, serviceContext, input)` is the SQL-only enqueue port for
financial owners. Call it in the **same transaction** as verified attempt success,
paid_version/paid_pending_business, or refund success, while using the shared
logical-order guard. Supply a stable eventId and paymentAttemptId (and local
refundId for refunds). Payloads derive from persisted immutable records; optional
providerOccurredAt is retained, and refunds default to their persisted provider
time. Exact replay returns the prior event; changed identity/payload conflicts.
Database deferred constraints reject financial success without an event. This
function does not authenticate provider evidence or authorize settlement.

Existing shared `PostgresPersistence.applyVerifiedSuccess/applyVerifiedRefund`
atomically enqueue events consumed by this worker. Main commit
`2f847aa06d5db64f7aeba7d33638303d900423aa` fixes shared refund enqueue: it includes
available provider time as UTC `occurred_at` before hashing/inserting the immutable
event, retains pending provider time when success omits it, and preserves the
original time/event/payload/hash on duplicate success.

Attempt 6 starts from the instructed rebased T15 commit `bb8c628`, whose base is
that main commit. The shared persistence file is identical to main; this task
has not reapplied the patch. All seven net changed paths are owned outbox files.
[persistence-handoff.md](persistence-handoff.md) preserves the historical patch
and regression description, with the dependency marked resolved in the base.
The earlier blocker and failed-check reports below describe older revisions.

The A/B shared-refund regression exercises direct success and pending-to-success
with supplied or retained provider time, lost reply, retry and deduplication.
It checks equal logical/local IDs, paid version A at current B, exact Money and
provider IDs; a separate failure injection checks refund/job/event rollback if
enqueue fails. `VerifiedPayment` currently has no provider timestamp field;
extending that shared interface remains a separate ownership concern.

Configuration (positive integers, validated at startup):

| Environment | Default |
| --- | ---: |
| OUTBOX_BATCH_SIZE | 10 (maximum 100) |
| OUTBOX_LEASE_MS | 60000 (maximum 3600000) |
| OUTBOX_TIMEOUT_MS | 45000 (less than lease) |
| OUTBOX_POLL_MS | 1000 |
| OUTBOX_BASE_DELAY_MS | 1000 |
| OUTBOX_CAP_DELAY_MS | 300000 |

Backoff is capped exponential with equal jitter and database-clock next_at. Only
safe error codes are persisted/logged, never upstream bodies or exception text.
Shutdown aborts HTTP and drains claimed work before releasing an owned pool.
Injected `DeliverEvent` collaborators must honor the supplied AbortSignal.

Co-located tests use real PostgreSQL 17 and HTTP. `outbox.test.ts` exercises two
independently mapped wire profiles through the production executor, all typed
outcomes, current B / paid A, claim recovery, stale and late replies, atomic ack
rollback, transaction-local enqueue, provider time and session-independent polling.
`fixtures.test.ts` starts the existing store-a/store-b processes, prepares actual
reserves (both B POSTs use the same key), and compares persisted outcomes with
their event journals, stock units, available/reserved/committed inventory and
effect counters after success, both refusals, duplicate delivery, outage and lost
or contradictory replies. Fixture compilation uses a private temporary directory
to avoid interference with other suites.

These are component observations, not live provider/store evidence. No external
payment prerequisite is claimed complete.

## Attempt-6 verification on the updated base

Fresh checks on 2026-12-04 used the instructed `bb8c628` application/test source,
with the provider-time fix already inherited from main `2f847aa`. This attempt
changes only the owned documentation to resolve obsolete blocker claims.

- `sh scripts/checks/run.sh validate`: passed, exit 0; build/typecheck/schema.
- `sh scripts/checks/run.sh component`: passed, exit 0; 34 files / 846 tests,
  zero skips. This includes all 53 outbox repository/worker tests, 14 A/B inventory
  tests and 38 shared persistence tests with real PostgreSQL 17 and HTTP.
- All six previously failing shared-refund timestamp scenarios passed, including
  retained pending time, immutable duplicate success and lost reply/retry. Both
  A/B atomic refund enqueue rollback cases also passed.
- The full diff against updated main contains only the seven owned outbox paths;
  shared persistence is identical to main. `git diff --check` passes.

Both wrappers ran unfiltered and sequentially in the pinned Node 24 Docker check
environment, using a temporary Compose override with a private dependency volume.
That volume was removed after completion; repository configuration was unchanged.
No application code or test assertions changed, and the historical patch was not
reapplied. The result is handed back for the Conductor's normal checks/review;
these component results do not establish Live payment/store acceptance.

## Historical evidence before the updated base

Historical checks before the attempt-2 shared-refund regressions, executed in the
repository's pinned Node 24 Docker check environment:

- `sh scripts/checks/run.sh validate`: passed on `6dbd4bc` (the implementation is
  unchanged in subsequent test/documentation commits).
- `sh scripts/checks/run.sh component`: passed on `897e360`, 34 files / 836 tests,
  zero skips, including all 59 outbox checks.
- Focused `vitest run server/src/modules/outbox/outbox.test.ts`: initially 41
  passed; the final full run covers its expanded 45 cases. Focused
  `vitest run server/src/modules/outbox/fixtures.test.ts`: 14 passed.

The original worker tests were added after its implementation; no earlier RED
run is claimed for that implementation. The provider-time regression below was
reproduced before its fix.

Attempt-2 provider-time fix, checked on `6fe07bd` in the same pinned Node 24
environment with real PostgreSQL 17:

- Before the fix, filtering `outbox.test.ts` to `retains provider time from shared
  refund settlement` reproduced four failures on missing `occurred_at` (A/B,
  direct success and pending-to-success; other cases excluded by the filter).
- After the fix, `vitest run server/src/modules/outbox/outbox.test.ts
  server/src/modules/outbox/fixtures.test.ts
  server/src/platform/persistence/postgres.test.ts`: 103 passed, zero skips.
  This includes six supplied/retained-time refund cases and two atomic refund
  enqueue rollback cases across A/B.
- `sh scripts/checks/run.sh validate`: passed, including typecheck/build/schema.
- `sh scripts/checks/run.sh component`: passed, 34 files / 844 tests, zero skips;
  all 67 outbox checks passed.

The initial concurrent wrapper checks encountered disappearing dependencies in
their shared `check_node_modules` volume; neither interrupted run is a pass.
The subsequent wrapper checks run sequentially with a temporary `COMPOSE_FILE`
override assigning that volume a private name, without changing repository
configuration. Use isolated dependency volumes when other jobs run checks on the
same Docker daemon.

Attempt-3 revalidation of `a7b19ee`, with no additional application changes:

- `sh scripts/checks/run.sh validate`: passed (typecheck/build/schema).
- `sh scripts/checks/run.sh component`: passed, 34 files / 844 tests, zero skips;
  all 67 outbox and 36 shared PostgreSQL persistence checks passed.

Both wrappers ran sequentially in the pinned Node 24 environment with a private
dependency volume supplied through a temporary Compose override. The component
tests used real PostgreSQL 17 and HTTP; the private volume was removed afterward.

Q18 continuation recheck of inherited `8465a40` on 2026-12-04:

- `sh scripts/checks/run.sh validate`: passed, exit 0.
- `sh scripts/checks/run.sh component`: passed, exit 0; 34 files / 844 tests,
  zero skips, including 53 outbox repository/worker tests, 14 A/B inventory tests
  and 36 shared persistence tests with real PostgreSQL 17 and HTTP.

Both wrappers ran sequentially with a private dependency volume, removed after
completion. This continuation changes only this owned README and the excluded
root handoff. The results include the inherited shared patch; the Q18 ownership
resolution described above remains outstanding.

Attempt-4 ownership-clean recheck of `2066259` on 2026-12-04:

- `sh scripts/checks/run.sh validate`: passed, exit 0 (build/typecheck/schema).
- `sh scripts/checks/run.sh component`: failed, exit 1; 33 files passed and one
  failed, 838 tests passed and six failed out of 844, zero skips. All six failures
  are the existing `retains provider time from shared refund settlement` A/B
  cases: four expose missing event `occurred_at`, and two expose a pending
  refund's persisted timestamp becoming null on success without a new timestamp.
- The other 47 outbox repository/worker tests, all 14 A/B inventory tests and
  all 36 shared PostgreSQL persistence tests passed. No test assertions were
  changed, filtered or skipped. The remaining timestamp failures are behavioral
  evidence of the shared persistence dependency, not an environment failure.

Both wrappers ran sequentially in the pinned Node 24 Docker environment, with
real PostgreSQL 17/HTTP and a private dependency volume removed afterward. The
final branch diff against current task base `bf2c0e8` contains only owned outbox
files; the shared persistence file has an identical blob to that base. The exact
unapplied patch and regression handoff remain in `persistence-handoff.md`.
At that revision, S5 was blocked until the authorized persistence owner fixed atomic
refund enqueue. The fix is now included in the attempt-6 base as described above.
