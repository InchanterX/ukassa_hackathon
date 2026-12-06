# Declarative plan proof boundary

`validatePlan(rawJsonBytes, context)` returns a bounded, deterministic report;
`withValidatedPlan(rawJsonBytes, context, effect)` throws `InvalidPlan` before
calling `effect` unless the **entire** candidate validates. The callback receives
a deeply frozen copy of precisely the canonical candidate that was checked.
There is no HTTP client, `eval`, template interpreter, SQL or subprocess in this
module. Import the named exports from `modules/plan/index.js`. The default
ServerModule only registers this pure service with scaffold discovery.

The caller supplies the exact persisted OpenAPI/docs bytes, and must persist
`openapi_sha256`, `docs_sha256` (when docs exist), `canonical_plan`, `plan_digest`
and its source/policy revision together. Plan digest uses pinned `canonicalize`
(RFC8785); source hashes use SHA-256 on original bytes, including whitespace.
Parsed/reserialized OpenAPI cannot substitute for the original bytes. Contract
JSON files under repository-root `contracts/` must accompany built modules.
JSON decoding uses Node's parser plus a duplicate-key scan. YAML OpenAPI decoding
loads the existing pinned `yaml` package only when needed. That package is currently
a root development dependency; installations that prune development dependencies
must retain/promote that pin to support YAML sources, or provide OpenAPI as JSON.
YAML aliases are disabled. Missing YAML decoding fails before HTTP and does not prevent JSON module startup.
Manifest changes belong to the scaffold owner and are outside this task.

## Trusted evidence, untrusted plans

`context.operationPolicy` is server-owned configuration, **never** a model field
or a copied OpenAPI vendor extension. Each HTTP operation needs its allowed
purpose(s). Every non-GET step needs an idempotency location/field with a reviewed
`evidence` reference; that binding must actually exist in the OpenAPI schema and
receive the original guarded `context.operation_key`. Declarations and a field
name alone do not prove idempotency. The integrator owns proving the guarantee
against documentation and behavior before supplying this configuration.

`step.idempotency` describes an insertion into a top-level body field or a
query/header parameter. The validator accounts for this insertion when checking
required request fields. An explicitly mapped value at that location must also
be the original context key; a literal, model input key, key on a different step,
or arbitrary field cannot satisfy the contract. Body insertion needs an explicit
object expression. Header names are case insensitive. `step_suffix`, if present,
is executor-owned deterministic derivation from the original key, never a new
random replay key. The executor must perform the validated insertion and persist
the derived binding and argument fingerprint before HTTP; validation does not
supply persistence or replay safety on its own.

For `deliver_event`, configure `operationPolicy[operationId].acknowledgements`
with separate `payment` and `refund` field evidence. Each field names the exact
JSON Pointer in that operation's response and an evidence reference. A finite
`enum_map` translation must also match its reviewed table. Required payment
fields are event_id/result/fulfillment_outcome/reservation_status, plus reason
on refusal; refund requires event_id/result. Literal outcomes, input echoes,
free order_status and unreviewed mappings cannot establish business semantics.
Missing evidence suspends the candidate. A pointer and evidence string are a
trusted integrator assertion, not automatically verified external documentation.

`context.dependencies` is the authoritative dependency graph for the installation
(default: no dependencies). Plan declarations must match it exactly. Missing or
disabled prerequisites, self/transitive cycles and enabled capabilities without
operations fail. A rejected candidate enables no capabilities; integration owns
retaining the previous active version and selective runtime drift propagation.

## Supported proof subset and bounds

The wire DSL is the frozen JSON Schema 2020-12 contract. Extra fields, source
kinds, transforms and raw executable text fail schema/parsing. Literal text is
inert JSON data and is never executed. JSON must have unique keys and valid
Unicode/finite canonical numbers. `input`, `step` and `item` pointers use RFC6901;
references require guaranteed present, typed fields. Step refs only address
preceding steps. Item refs require a bounded map. Maps cannot prove fields on
unknown array items. Money conversion permits exact decimal strings and proven
RUB/USD/EUR scales; the executor still rejects invalid precision/overflow.

OpenAPI 3.1 GET/POST/PUT/PATCH/DELETE routes are indexed by unique operationId.
Routes must be relative paths, with exact path parameters and no encoded,
traversal, query, fragment or backslash segments. Request path/query/header/body
fields, required fields and successful JSON response schemas are checked.
Success proof includes explicit `2xx`, `2XX`, and `default` whenever an unlisted
success code can select it. A default response must then have a JSON schema and
prove every normalized output, including both payment and refund acknowledgements.
Only `2XX` or all 100 explicit success codes make `default` error-only.
Authorization/Cookie/Host/Forwarded and transport-control headers belong to the
server. OpenAPI `servers` are metadata: they never select a destination here.
Executor destinations and source fetching still require the network owner's
allowlist/DNS/redirect policy. No network permissions derive from this module.

Schema proof supports local acyclic refs, objects/arrays/scalars, finite scalar
enums/consts, unions with proven oneOf exclusivity, intersections of supported
constraints, and finite one-property scalar const conditional branches. Conditional
discriminators must contain only `const`; siblings (including `enum`, `type`,
string constraints and nested compositions) are unsupported and reject the
candidate before the effect callback. The discriminator's source domain is checked
before branch selection. Complete allOf clauses retain their siblings, and selected
then/else branches are recursively expanded. Proof retains outcome/reservation
correlation through nested object branches. Every
possible documented success response must normalize correctly. Unsupported
schema constructs or constraints that cannot be proven fail closed, including
external/recursive refs, optional pointer targets and arbitrary correlations
between independent fields. This is deliberately conservative, not a complete
JSON Schema implication solver. Source regexes are not executed; literal pattern
proof is restricted to fixed audited money/currency patterns. Identical successful
response schema declarations in the same source document share one proof;
every distinct applicable default schema still requires its own proof.

`const` intersects `enum`; neither overrides sibling `type`, numeric inclusive or
exclusive bounds, Unicode code-point length bounds or the two audited patterns.
Finite domains are filtered by all these constraints, including before enum_map,
currency-scale and branch-exclusivity checks. Empty domains and contradictory
length/numeric/integer/object bounds reject the candidate, including in unused
response fields, array items and additional-property schemas. Impossible branches
are rejected conservatively rather than used as vacuous compatibility evidence.
Keywords apply to their JSON types; a numeric bound does not restrict a boolean.

Explicit refusals include object/array-valued const/enum, finite format/multipleOf
or other unsupported sibling constraints, unexpanded finite compositions,
arbitrary regex patterns, format combined with length/pattern constraints, formats
other than date-time/uri, multipleOf and uniqueItems=true. Boolean subschemas
(including false if/then/else/items) are unsupported and rejected; false
additionalProperties remains supported for closed objects. Conflicting type
intersections and unprovable union/condition correlations also reject. Types
must be declared or proven from finite scalars; properties alone cannot
establish an object type. Object/array literal expressions are instead proved
structurally, without claiming support for composite finite-domain equality.
Schemas with $id resources or unsupported schema/OpenAPI dialects also refuse;
local refs cannot silently change resolution scope. This subset deliberately
avoids a general JSON Schema evaluator.

Default validation limits: 256 KiB plan, 2 MiB per source, depth 32, 2000 expression
nodes, 12 steps per normalized operation, 1000 ms, 128 response combinations.
A fixed work ceiling and finite schema-branch ceiling additionally bound proof.
Caller overrides must be positive safe integers. A monotonic clock can be supplied
for controlled tests. Synchronous parsing is byte/depth bounded; the deadline is
checked at bounded work points and is not process-level preemption. Executor
runtime bytes, map items, wall clock, network timeouts and steps remain separately
enforced by the executor owner.

## Event and financial boundary

Both output expressions must validate **before** any HTTP, even for a payment-only
fixture. `output` is BusinessAck; `refund_output` is RefundAck. Backend workers
select by immutable persisted event.type. Conditional schema proof rejects
fulfilled without committed and cannot_fulfill without released/expired and a
nonempty observed reason. Unknown or independent outcome/status enums cannot
establish these state combinations.

`validateEventAck(event, ack)` checks the actual normalized ack, both typed schemas,
state.md combinations and exact event_id. It produces no state transition. The
worker must additionally validate the immutable paid version/reservation context,
lease fencing and atomically persist ack/order/reservation transitions. Timeout,
outage or missing ack never becomes a synthesized business refusal. RefundAck
only establishes refund delivery and never commits a purchase reservation.

## Verification boundaries

Co-located tests exercise static rejection through the public gate and assert a
spy HTTP seam is called zero times. They also exercise complete positive product,
composite mutation and payment/refund mappings, and runtime ack combinations.
They do not establish that an independently implemented HTTP executor uses the
gate, or prove PostgreSQL transactions, host isolation, Live generation or payment.
See `docs/evidence/experiment/` for the separate historical audit and current run
results. The original tests were added after implementation; subsequent proof
regressions were exercised before their fixes as recorded in that evidence.
