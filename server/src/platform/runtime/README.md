# Runtime probes, traces and termination

PostgreSQL owns orders, attempts, immutable versions, intents and fenced leases.
Runtime owns dependency observations, technical stdout metadata and process drain.
Trace context is never authorization or financial state.

`/health/live` remains the app's process-only handler. Runtime readiness checks
all migration markers in PostgreSQL and consumes a synthetic bounded-TTL bucket
through the **existing distributed limiter**. This exercises Redis Lua, TIME,
HMGET, HSET and PEXPIRE without consuming a guest's quota. Database connect/query
and Redis connect/handshake/command waits are bounded. Concurrent probes share
one observation; a failed observation is not cached. Idle PG errors on both the probe pool and the shared business pool are handled
without printing connection details. No probe invokes model, store or payment.
The app also runs registered module ready hooks; future hooks must stay local.
Any failed Redis observation discards the probe connection, including when the
limiter's own command timeout wins the race against the outer probe deadline.
The next observation reconnects instead of retaining a stalled command stream.

Migration discovery uses the package path independently of cwd. Both
`server/src/platform/runtime/index.ts` and
`server/dist/platform/runtime/index.js` resolve
`../../../../server/db/migrations/` to `server/db/migrations/`. The Dockerfile copies that directory. Discovery now runs
inside readiness, so missing files make the app unready rather than preventing
its liveness endpoint from listening. The earlier compiled-path finding does not
match this tree; the compiled App8080 smoke below checks the actual built module.

Runtime installs tracing after service registration, before workers start, using
existing public ports:

| Observation | Correlation source |
| --- | --- |
| HTTP completion | Generated Fastify request ID and status |
| Successful order/attempt HTTP response | Explicit fields from owner-scoped order/payment routes |
| Browser/agent/official MCP store tools | Request-bound tool result and transport kind |
| Integration execution | Validated output and explicit integration version |
| Provider create/reconcile start/result/failure | Server-owned persisted attempt/order/version, captured before I/O |
| Outbox integration delivery | Immutable event/order/version and its retained integration version |

Use `request_id`, `order_id`, `order_version_id`, `attempt_id`, `event_id` and
`integration_version_id` to join JSON stdout. Not every event has every field:
background work has no invented originating request ID. Attempt/order-version
links join reconciliation to the event's order/version. Current B and original
attempt A are emitted separately, so B's integration is never attached to A.
Identifiers are restricted to single-line technical strings (maximum 256 chars).
External identifiers outside that alphabet are omitted, never transformed.

Projection excludes headers, URLs, request arguments, session/principal IDs,
operation/idempotency keys, provider correlation values, full objects, errors,
model dialogue and protected operator reports. Error text is never serialized.
The observer preserves service arguments/results/errors and adds no network call,
retry, transaction or payment authority. A logger failure cannot fail an already
completed action. Protected operator reports retain their existing auth path.

SIGTERM marks the process stopping before calling the registered outbox worker's
`stop()`. Readiness and new work get 503 while the process-only live probe stays 200;
worker polling/claims stop and its active work
settles before app close drains HTTP and dependency resources. A positive integer
`SHUTDOWN_GRACE_MS` sets the hard deadline (default 25000 ms); a stuck drain exits
with failure at that deadline. A failed close retains the deadline. Remaining
intents/jobs recover through existing PostgreSQL revisions and lease fences.
Runtime never marks an interrupted payment failed or creates a replacement.

## Component evidence (attempt 2)

Tests were added after the implementation; no prior behavioral RED is claimed.
The focused command is `npx vitest run server/src/platform/runtime` inside the
pinned Compose checks container. Twelve checks cover:

- Source/compiled migration layouts and missing-file failure.
- PG query/schema and Redis limiter/connect failure followed by recovery, while
  process liveness stays 200 and business service counters stay zero. These
  deliberately substitute external client seams; they are not an operational
  PG/Redis restart or production ACL test.
- A stalled Redis handshake bounded by the probe deadline, then reconnect.
- Concurrent request isolation and stdout canaries across HTTP/MCP tool,
  provider create/reconcile (including a lost reply) and durable delivery
  observations; protected report contents, denied-order data and arbitrary errors
  stay absent.
- SIGTERM while a **real PostgreSQL 17 claim is committed but not returned**:
  reject new HTTP, zero delivery calls from stopped work, leave the event durable
  when retry persistence fails, recover the same event/hash under a new fence,
  reject old ack/retry, preserve succeeded payment and paid version.
- A configured hard drain deadline and idempotent repeated SIGTERM.

The compiled smoke builds the server, imports `server/dist/platform/runtime`,
loads the real migration names, and listens on 127.0.0.1:8080 with unreachable
local PG/Redis: live 200, ready 503, live still 200, then clean close. This is a
runtime-only smoke, not proof of all application modules or image packaging.

## Evidence boundaries

The payment adapter remains intentionally unavailable pending actual MCP evidence;
there is no registered reconciliation worker in this base. Its public reconcile
port is instrumented and component-tested; a real financial end-to-end trace is
not claimed. Production integration delivery is observed at integration.execute;
standalone outbox binding execution without the integration module is outside
that trace seam. Legacy executor objects closed over before runtime are covered
by successful HTTP projections or the production integration dispatcher, not by
replacing the official request-bound facade alone. Any future worker must expose
its stop lifecycle to runtime before it starts claiming.

No existing target Loki/access was supplied. Collection/search is not verified;
no separate Loki was installed. Stdout canary evidence is independent of Loki.

## Executed check results

On 2026-12-04, the configured `sh scripts/checks/run.sh validate` passed.
The default shared-volume component invocation failed during worker startup:
274 tests passed, followed by 33 fork-start errors; it is not a suite pass.
Dependency-volume interference is suspected; that run did not establish a
behavioral regression.

A dedicated dependency-volume rerun passed validation and all **858 tests in
38 files**, including all 12 runtime checks, with zero skips. The configured
scripts were then repeated at code revision `241d06f` using a temporary Compose
override of only the checks container's `/workspace/node_modules` volume:
validation passed and the full component run again passed **858/858**, exit 0.
Image, entrypoint, test selection and assertions were unchanged. The temporary
override and completed task-owned dependency volumes were removed afterward.
No shared check harness or deployment files were changed.

After the final adjustment preserving liveness during drain, the focused runtime
checks passed **12/12** again and the server build passed (22:12 UTC). The full
858-test result above precedes only that focused, tested probe exemption.

## Attempt 3 verification

At source revision `ff64871` on 2026-12-04, a new regression covers the limiter's
command timeout occurring before the outer probe deadline. Before the fix,
readiness checks passed 3/4: the stalled connection was not discarded. After
the fix, the focused runtime run passed **13/13**, including log canaries and
the PostgreSQL claim/shutdown/fencing scenario.

`sh scripts/checks/run.sh validate` passed, and
`sh scripts/checks/run.sh component` passed **859/859 tests in 38 files** with
zero skips (198.51 seconds). Both configured commands ran in the pinned Compose
checks service with a temporary `COMPOSE_FILE` override assigning only
`/workspace/node_modules` to this attempt's dedicated volume. This avoids other
active checks containers' dependency writes; image, harness, test selection and
assertions were unchanged. Dependency-failure probes still substitute PG/Redis
client seams; no production restart or existing-Loki evidence is claimed.

## Attempt 6 history recovery and verification (2026-12-05)

The fresh checkout and fetched remote T20 both contained
`ae513111f573aa1b5066dec946f07f3e4769d8b0` (left/right count 0/0).
That HEAD was preserved as `backup/8638c40e-attempt6-start` before fetching.
No earlier HANDOFF or additional local commits were available in the checkout,
reflog or unreachable objects; unpublished attempt-5 progress cannot be recovered
from this clone. No push, force operation or remote/config change was performed.

The requested verification base `065ba2b62efd9d67c5e410b33b84cdc822272da2`
was missing from T20. Merge commit
`2f61153504a013ccd9bb890a4acc46de6617a533` preserves both histories without
conflicts or rewriting published commits. Its diff against that base contains
only the seven runtime files, with runtime contents unchanged from `ae51311`.
The base's existing checks isolation and Q20 documentation were incorporated
without manually editing their files. The unrelated newer main fixture-timeout
commit was not included.

Verification at **`2f61153504a013ccd9bb890a4acc46de6617a533`**, before these
documentation-only additions:

| Check | Result |
| --- | --- |
| `npx vitest run server/src/platform/runtime` in pinned Compose checks, fresh dependency volume | 13/13, 4 files, exit 0 (7.06s) |
| `sh scripts/checks/run.sh validate` | pass, exit 0 |
| `sh scripts/checks/run.sh component` | 859/859, 38 files, zero skips, exit 0 (215.00s) |

The preliminary run at `ae51311` also passed validate and component (859/859,
38 files, exit 0, 190.52s). The historical store-b lost-reply timeout at
`dev/fixtures/src/runtime.test.ts:146` did not reproduce: that case passed in
997ms, then in 921ms on the merged revision, with its existing 5000ms limit.
All 13 runtime checks passed in both full runs. This does not establish the historical
timeout's root cause; no speculative runtime fix or test weakening was made.

Complete stdout and stderr are saved separately, with actual shell exit codes,
under `/tmp/ukassa-T20-attempt6/` for the preliminary run and its `merged/`
subdirectory for the merged revision. These local artifacts are not committed
and may not survive a fresh workspace. The merged configured commands use the
base's isolated-volume harness without Compose overrides or test exclusions.
Fastify deprecation warnings are retained in stderr, not treated as failures.

Q19 boundaries remain: HTTP/MCP/financial modules and real checkout/payment
integration were not modified. The unconnected correlation paths and unavailable
financial reconciliation/Live/Loki evidence described above remain open; passing
component checks do not establish that end-to-end operational evidence.
