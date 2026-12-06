# Payment MCP observation and binding status

**T03 OPEN; T16 BLOCKED; R04 BLOCKER.** Updated from the attempt-5
human instruction and Q20 continuation. The operator channel is specified:
`k8s-node1`, MCP
`https://mcp.yookassa.ru`, test shop `1555147`, Bearer MCP token. The agreed
credential reference is namespace `hack-ukassa`, Secret `ukassa-yookassa`, key
`mcp-token`, backend env `PAYMENT_MCP_TOKEN`. This supersedes the earlier missing
endpoint/profile assumption. No real operator capture or trusted receipt has
arrived; the Secret's presence, scope and accessibility are not established.
Musician has no Kubernetes Secret access. No external payment or Secret lookup
was attempted in this authoring continuation. No token value is supplied,
requested or stored here. This document contains no observed external wire mapping.

## Q20 continuation

T03 was merged at `d61c589b89bbebf5fd227559e17c974475f34105`, but the
operator live probe has not been executed and no verified bundle has been
provided through the Orchestra attachment channel. Merge is not live evidence:
T03 remains open, `checkout=false`, no real bundle or reviewed MCP mapping is
available, and the T16 prerequisite remains open (T16 blocked). For operator
execution, use [`scripts/payment-probe/README.md`](../../scripts/payment-probe/README.md)
in current main; do not treat historical local checks as verification.

Notifications are reported configured at
`https://ukassa.hack.faberge-eggs.ru/api/provider/notifications` for
`payment.succeeded`, `payment.canceled`, `refund.succeeded`. Configuration is
not evidence of route deployment, delivery, authentication or verified settlement.
The [operator commands](../../scripts/payment-probe/k8s-node1.md) cover exact-SHA
source transfer, safe private token loading by the operator, discovery and actual
capture, redacted return, independent receipt and T22 configuration handoff.

The sealed Q1 decision remains in force: actual `tools/list` and test
`tools/call create_payment` through the real MCP must establish all guarantees
before checkout. Direct API behavior, fixtures, SDK source inspection, synthetic
component tests, checksums and screenshots cannot satisfy that prerequisite.

## Available implementation

Implementation revision: `eed63f9f20bdf34913612ec6712534b0681bb608`.

- `scripts/payment-probe/probe.mjs` supports an operator-run or authorized-runner
  capture using an explicit HTTPS/test profile and private scoped credential
  file. It records actual SDK list/call data and correlated HTTP request/outcome
  traces. It performs only explicitly configured calls from observed tools/list.
- `seal.mjs` combines intact capture with redacted source-linked effect, proxy,
  status, refund, notification and expiry observations. SHA-256 covers every
  schema/input/result/trace file; manifest records UTC times, source revision,
  probe/SDK/transport versions and nonsecret profile/endpoint/authorization refs.
- `ingest.mjs` checks a separate trusted artifact receipt, inventory, hashes,
  redaction, protocol structure, referenced values and mandatory coverage. Its
  best outcome is `complete_for_mapping_review`, always `checkout:false`.
  The receipt is trusted input from the attachment/runner channel; the CLI does
  not authenticate the channel. A bundle cannot self-attest live provenance.
  Discovery completeness requires one connected cursor chain, unique tools and
  correlated HTTP responses before calls. Successful calls retain the actual
  MCP result envelope; the response-loss event is linked to the unknown create
  and recovery must use a successful noncreating read. Embedded JSON redaction
  fails on credential overlap with identity/Money instead of rewriting evidence.
  Refund records now require successful calls to the mapped MCP read, with each
  refund's ID/payment link/Money/status preserved in the actual result. An
  operator summary alone is insufficient. References can address decoded fields
  inside original MCP text JSON without replacing the original envelope.
  Create evidence now links the request key and `inputCorrelation` to the
  returned correlation/ID/Money/status of the same successful `create_payment`.
  Repeat evidence requires distinct ordered calls with identical arguments and
  a returned original identity from the original create or its mapped recovery
  before replay. A single repeated result or detached summary cannot establish
  both identities. Recovery must follow its correlated lost create; changed
  arguments, keys and zero-network conflict outcomes must share actual source
  events. Duplicated roles and partial argument objects are rejected.
  Status ID/correlation/Money/status must likewise share one successful result
  of the mapped reconcile tool, with unique role references. Recovery ID and
  correlation must share a successful read of that same mapped tool. Detached
  summaries, request fields, create results, mismapped tools and fields split
  across reads cannot establish those records. Authentication remains subject
  to review of the real source evidence.
  Payment expiry likewise requires returned ID/correlation/exact Money/status
  and deadline from one successful actual create or mapped reconcile result.
  The reservation deadline comes from a separate `store-reservation` observation
  with a nonsecret source artifact reference. Detached timestamps and an
  application TTL cannot establish either source. Independently observed equal
  deadlines are permitted; actual semantics/authentication remain unverified.
- `server/src/modules/payment-provider/index.ts` registers an unavailable
  provider through existing module discovery. Capabilities are all false.
  Create returns `unknown` with `sent:false`; reconciliation stays `unresolved`;
  refund reads are unverified/incomplete; all notifications are rejected.
  It performs no payment I/O and emits no payment URL or verified snapshot.
- Shared boundary helpers validate conservative immutable IDs, exact BIGINT
  Money with an explicit currency set, correlation/provider-ID equality,
  persisted request fingerprint, return origin, HTTPS destination allowlist,
  status, evidence reference and calendar-valid provider expiry. These helpers
  validate data only; they do not authenticate a snapshot or establish an
  actual provider field mapping.

Runbook and local evidence vocabulary: [payment probe](../../scripts/payment-probe/README.md).
The internal `PaymentProvider`/`PaymentAttempt` types are application ports,
not asserted external MCP schemas. Payments/PG must persist the key, original
arguments fingerprint, immutable version and attempt before I/O, and enforce
the logical-order barrier across replicas/restarts. The probe's in-memory key
guard is local to one capture and does not replace that durable owner.

## Actual mapping: unavailable

| Application method | Actual MCP tools/fields | Current behavior / required evidence |
| --- | --- | --- |
| `capabilities()` | Unknown; no real list/schema/call bundle | All guarantees unverified; checkout false. Require trace references for every mandatory guarantee. |
| `create(attempt)` | Required tool name `create_payment` comes from Q1; its arguments, outputs and idempotency/correlation fields are unknown | No network. Need actual list/input/result mapping, stable key/correlation, exact amount/currency/status, immutable payment ID and permitted HTTPS URL semantics. |
| `reconcile(attempt)` | Tool name, authenticated lookup fields, pagination/completeness and negative-result semantics unknown | Always unresolved. Need same-attempt recovery after an intentionally lost response with one observed effect. Never infer `failed_to_create` from unknown or empty/incomplete lists. |
| `refunds(payment,cursor)` | Read tool, payment/refund links, Money/status/time/cursor and exhaustion rules unknown | No verified snapshots; complete false. Need authenticated external partial/full refund and missed-notification scan traces. No refund creation method is exposed. |
| `verifyNotification(request)` | Callback delivery/authentication scheme and any authenticated-read tool unknown | Rejects every body, including forged or mismatched IDs/Money; oversize body is rejected. Need authentic, fake and mismatched traces showing no snapshot from unverified payload. A proven wakeup plus server read is acceptable; no direct API signature/header is assumed. |

Provider payment URL hosts/paths and redirect behavior are **unobserved**. The
HTTPS helper's host check is only a necessary syntactic check. A future binding
must additionally prove permitted checkout paths/query semantics and absence of
an open redirect; no host is enabled by this implementation. Return navigation
never confirms a payment. Payment expiry is unknown and is never synthesized
from session, dialogue or reservation settings.

## Guarantee ledger

| Required observation | Actual result | Specific missing artifact |
| --- | --- | --- |
| Real test MCP discovery/create | not_verified | Trusted-receipt bundle with complete tools/list schema and successful tools/call create_payment input/result. |
| Stable correlation and idempotent repeat | not_verified | Two distinct ordered create calls with identical whole arguments, original/repeated returned identity (or original mapped recovery before replay), and independently sourced effect counts before/after repeat. Equal Money alone is insufficient. |
| Lost response and recovery | not_verified | Recorded loss boundary, unknown application result, authenticated lookup of the same attempt, and one effect after recovery/replay. |
| SDK/transport/proxy retry boundaries | not_verified | Real transport request counts and proxy retry policy/observations. Local retry blocking and SDK configuration do not prove upstream behavior. |
| Same key with changed arguments | local regression passed; provider behavior not_verified | Probe/adapter reject changed local input before I/O. Still need external observed behavior documented independently. |
| Authenticated status | not_verified | Actual authentication mechanism and one successful mapped MCP read returning correlated ID/Money/status. |
| Refund discovery | not_verified | Actual successful mapped MCP reads containing partial/full refund IDs, original payment links, exact Money and separate statuses; authenticated pagination exhaustion and missed-notification recovery evidence. |
| Callback authenticity | not_verified | Actual verification/read contract plus valid/fake/mismatched callback traces; fake payload must produce no verified financial snapshot. |
| Separate payment expiry | not_verified | Actual correlated create/status result with returned ID/correlation/Money/status/deadline, independently sourced store reservation result, and verified expiry semantics. |

## Remaining action and contract limits

The next step is operator execution on k8s-node1 using the supplied references,
then the real redacted bundle through the existing artifact channel with a
separately trusted receipt. The operator checks Secret existence/test-shop scope;
Musician does not retrieve the Secret. An already authorized network runner with
explicit test scope/private mount remains supported by the same probe interface.
Follow the runbook; no authoring credential is requested. Review real referenced
observations, then bind only proven tool,
field, authentication and retry semantics to the adapter and record them here.
Capture/ingestion success does not perform that binding or close T03.

T22 owns alignment of the actual MCP endpoint, `PAYMENT_MCP_TOKEN` Secret ref,
namespace `hack-ukassa`, public origin `https://ukassa.hack.faberge-eggs.ru` and
the callback route with the runtime/chart owners. T03 supplies these references
without changing deployment files or claiming observed deployment correctness.

No deficiency in the unknown MCP has been observed, so no unsupported claim of
a provider defect is made. If actual evidence lacks a guarantee, the necessary
MCP change is specific: stable caller key/correlation accepted and returned;
idempotent same-key creation with changed-args rejection; authenticated unique
lookup/recovery by that correlation; documented SDK/proxy replay boundaries;
authenticated paginated linked refund reads with completeness; a verifiable
callback or safe wakeup plus authenticated read; independently exposed payment
expiry. Supply real traces demonstrating the change. A ban on retries alone
cannot replace reliable recovery, and a negative list cannot establish no effect
without proven complete authoritative absence semantics.

T03 stays open and T16 remains blocked; dependent financial work is not marked
complete. Sessions/integration/orders/UI/outbox/fixtures/packaging/T24 preparation
continue independently. There is no new approval gate, direct API/mock payment
path, or permission to change Q1 due to elapsed time.
