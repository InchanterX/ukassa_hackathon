# Bounded executor

The default module now registers the contracted browser prepare/get/cancel routes
and official SDK `/mcp` initialize/list/call transport. It installs the existing
shared security runtime: browser mutations require guest cookie + exact Origin;
MCP requires an owner-bound machine bearer on every request. Exactly five buyer
tools are listed. Worker events are never buyer tools.

Agent runners use `app.storeTools.forAgent(authenticatedRequest).execute(tool,
arguments, signal?)`. This production execution boundary binds the owner before
model arguments enter it and rechecks session/credential liveness on every call.
It accepts neither a principal nor a policy in model arguments. The full model
loop and `/api/chat/runs` orchestration remain the agent owner's responsibility.

T13 connects its server tool dispatcher to this installed boundary inside the
authenticated `/api/` handler, after the shared security hooks have run:

```ts
import type { BuyerTool } from '../executor/index.js';

// request is the real FastifyRequest authenticated by app.security, never a
// model-provided identity. toolName has been checked against the five buyer tools.
const storeTools = app.storeTools.forAgent(request);
const result = await storeTools.execute(toolName as BuyerTool, parsedArguments, runSignal);
```

Register the executor module before the agent module. The root module loader
already discovers the executor default export. Bind once per authenticated run;
never share that callback across owners. The callback copies the authenticated
identity and checks the live PostgreSQL session on every invocation, including
reads and completed replays. Foreign local/external order IDs supplied later by
the model are checked by the production orders policy, independently of request
reference checks. Expired/revoked sessions cannot reuse a retained callback.
Only the five `BuyerTool` names are accepted at runtime; `deliver_event` remains
worker-only. T13 should not construct `Executor`, supply a principal, select
bindings, or add another orders policy/HTTP client.

T13 must retain the original `operation_key` and exact arguments for retries of
the same mutation. A changed purchase needs its own guarded intent; changing the
key cannot bypass an unresolved intent or any payment barrier. Treat
`operation_unknown` as unresolved, not as permission to generate a replacement
key or retry an unproven store operation. The execution boundary validates exact
Money/output and returns the saved immutable snapshot on identical completed
replay, even after current-version changes; use an authorized read for current
state. Pass the run's AbortSignal to bound execution. Map errors through
`executionError` from `executor/service.js` for a sanitized envelope.

T08's component evidence stops at this authenticated dispatch boundary. T13 and
T21 still need to verify the real `/api/chat/runs` → model tool call → `forAgent`
→ store chain, stable keys across run recovery, owner/session denial and stale
intent/no-effect behavior through that chain, plus consent/payment orchestration.
No model loop or chat route is implemented here. Payment MCP integration and its
Live evidence belong to T03 and are not prerequisites for these executor tests.

Every adapter uses `createPostgresExecutor(rawPlan, validationContext, config,
pool)`, which wires `PostgresPersistence` and `PostgresOrdersPolicy` to the same
pool. The lower-level `Executor` supports explicit collaborators for component
tests and server-only worker callers; never construct its principal from inputs.
Plans must pass the shared semantic validator.

Configure trusted bindings with `createExecutorModule({ bindings, ...securityOptions })`
or mount a server-only JSON file and set `EXECUTOR_BINDINGS_FILE`. The file shape
is `{ "plan": "<exact plan JSON>", "validation": { "openapi": "<exact source bytes>",
"docs": "<exact docs bytes>", "operationPolicy": {} }, "config": { ... } }`.
`config` is `ExecutorConfig`: store/integration IDs, server URL, destination bounds,
allowlist, server auth headers and independently reviewed replay evidence. Keep
credential-bearing bindings in a Secret mount, never browser/model input. Local
mounts are limited to 5 MiB. Remote sources still use the bounded source fetcher.
Before each call, the configured integration ID, canonical plan digest, persisted
plan and source checksum must match PostgreSQL's active version. Missing bindings
return dependency_unavailable before intent/HTTP effects. Invalid configured
bindings fail startup; activation of a different bundle requires module restart.

Browser prepare reads its owned persisted cart and selected product identities;
items/prices cannot be submitted in PrepareRequest. Stale revision is rejected
before execution. Original browser request/cart revision are included in the
durable intent fingerprint. Policy preparation/completion lock and recheck the
cart, so edits while HTTP is in flight cannot apply a stale snapshot. A reserved
server-only `__browser_input` step durably stores the original normalization
before HTTP; its key is the original operation key. Plan step IDs cannot collide
with this metadata. Identical replay uses that input and the saved immutable
snapshot even after cart/current-version edits or module restart; changed browser
arguments conflict first. Prepare returns a deterministic Order envelope for that
original mutation. GET/cancel use the existing safe current session projection;
no database rows are exposed.

Integration owns the active immutable plan/version, reviewed operation policies,
configured server URL, separate source/destination allowlists and server-only auth.
Use `SourceFetcher(new BoundedHttp(sourcePolicy))` for OpenAPI/docs/ref bytes.
The existing validator accepts only local OpenAPI references; remote references
remain unsupported and fail validation. Source fetches never receive store auth.
Network allowlists match exact origin and a path boundary. Private/loopback access
requires `internal.operatorPermission` on the matching entry; metadata is always
blocked. All DNS answers are checked; one checked IP is pinned to a fresh socket.
TLS verifies the original hostname. Metadata addresses, translation/tunnel ranges
and unusable destinations are denied even with internal permission. Redirects
fail explicitly without following. Store auth is configured only as server-owned
headers; model mappings into declared API-key header/query fields are rejected.

`OrdersPolicy` is a REQUIRED shared boundary for every mutation and owner-bound
get_order. Without it these operations return dependency_unavailable before HTTP.
`PostgresOrdersPolicy` authorizes the owner/worker, resolves original versions and
reservation, checks the payment barrier, and commits/retrieves the intent under the
same logical-order row lock used by persistence edit/confirm/begin/settlement.
It also serializes scoped keys and first-order allocation with transaction advisory
locks. A new key cannot bypass an unresolved mutation. The executor checks the returned
identity/key/fingerprint, claims its fence, persists each step before sending,
then persists the validated response under the same revision/fence. Completion
rechecks the stored intent/fence/revision and original target, validates output,
and atomically inserts the immutable snapshot/reservation, updates current version
and completes the saved result. Cancel atomically releases the original reservation
and marks the unpaid order canceled. Neither path holds SQL locks across HTTP.

Initial prepare can allocate an owner-bound logical order without a local ID only
if that owner has no existing order. Otherwise callers must supply the existing ID;
an explicit independent-purchase orders workflow must authorize further new orders.
Dropping the ID or changing keys cannot mint an order around the payment barrier.
The future prepared version ID is the persisted intent ID, stable across crashes.
Reprepare records its original reservation_version_id and never retargets current
after HTTP. Completed replay returns the original result even after current changes.

The caller must supply local_order_id/logical_order_id/order_version_id,
operation_key/requested_ttl_seconds/store_id via the guarded context. Initial prepare
has a null intent order_version_id and its durable future context version;
reprepare/cancel identify their original reservation target. Worker deliver_event
requires an exact immutable outbox payload/hash and its original paid integration
and version, with event_id as operation_key. Saving its HTTP result does not apply
the business acknowledgement: the existing worker must call persistence.acknowledge
with the current lease to atomically update delivery/order/reservation state.

Production-policy tests cover both the common executor and the registered browser,
request-bound agent tools and SDK MCP client against real PostgreSQL 17 + HTTP.
They assert no HTTP/intent effects for every payment barrier, stale-intent retries,
stale last responses, cart edits, owner/Origin/credential denial, immutable
snapshots/reservations, original-key B payloads, crash/lost-reply recovery and
mounted/missing/inactive bindings. The agent consumer in these tests supplies tool
calls at the server dispatch seam; it is not evidence of a complete model loop.
Targeted `forAgent` regressions supply tool arguments after the authentication
request (so request reference hooks cannot mask a policy bypass), attempt foreign
prepare/read/cancel and saved replay, expire/revoke cached sessions before fresh
execution and completed replay, race a conflicting reprepare against controlled
HTTP, and restart both completed and unknown operations. They assert persisted
intent/order state, exact original-key payloads and HTTP/effect counters. Existing
cross-adapter tests reject stale replies and stale-intent retries and all four
payment barriers. Run these with
`npx vitest run server/src/modules/executor/orders-policy.test.ts` in the configured
Node 24 check environment with real PostgreSQL 17 (`pg_ctl` available, or
`PERSISTENCE_TEST_DATABASE_URL`); no in-memory policy/database substitutes are used.

Replay is scoped by store/integration/tool/original key and a canonical immutable
input fingerprint. A completed intent returns the saved result. Completed steps
are reused, including B's estimate key. Every mutating step receives the exact
original operation key. Step suffixes fail closed until the validator proves their
semantics. Completed durable steps can finish a crashed operation without HTTP or replay
proof. After a lost reply/crash, an unresolved processing/unknown mutation can
resume only with trusted `config.replay[operation_id]` evidence
of original-key, same-result and concurrent-safe replay. A declaration in a plan
or model text is insufficient. Without that proof it remains operation_unknown;
external reconciliation must use the existing persistence reconciliation port.
Network I/O never runs in SQL transactions. Stale results cannot save steps or
complete intents; original effects remain available for reconciliation.

Runtime input/output schemas, exact Money, line arithmetic, currency, opaque IDs,
server version aliases, event ID and finite expression budgets are checked. Path
parameter values containing separators/percent or dot segments fail before HTTP;
query values are URL encoded. No URL or auth is taken from expressions.
