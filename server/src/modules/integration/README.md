# Integration lifecycle owner

`createIntegrationModule()` is discovered by the existing root loader. It installs
module-owned PostgreSQL tables under the shared migration advisory lock, registers
all six protected operator resources, and decorates Fastify with `app.integration`.
The existing security hooks authenticate a separate operator cookie, enforce
PUBLIC_ORIGIN on mutations, limit requests and return no-store errors/reports.

Generation always uses `app.model.execute()` with structured JSON output. There is
no fixture/plan fallback. Edit takes a base version and creates another immutable
candidate, including schema/semantic failures. Reports contain checksum, API
version, canonical plan digest, field/step references in the plan, route mapping
diagnostics, warnings, errors and unsupported/suspended capabilities. Source bytes,
reviewed policy and validation details remain in protected persistence, not logs.
The model protocol uses `{plan_json: "<integration DSL JSON>"}` and a `schema_json`
string for the input schemas. This preserves legitimate DSL keys such as `headers`
through the shared model boundary's credential-key filtering, while its text and
known-secret sanitation still applies. Source-bound reviewed purposes, bindings
and dependencies accompany the generation request. The stored/public candidate
contains the decoded DSL, and the existing validator independently checks it.

`INTEGRATION_POLICY_FILE` names a trusted operator mount, capped at 1 MiB. It is
JSON containing `openapi_sha256`, `docs_sha256`, `operationPolicy` and optional
`dependencies` using the existing plan validator's ValidationContext shape.
Both hashes must match the fetched snapshot exactly; source/model text cannot
supply policy. Missing or stale policy permits review of invalid candidates but
cannot activate. Idempotency/event semantic evidence must be reviewed by the
operator using actual docs/behavior. Do not copy model claims into that evidence.
The docs hash covers the UTF-8 bytes of JSON.stringify([{url,text},...]) in source
URL order, including empty `[]` for no docs. The OpenAPI hash covers the original
bytes unchanged. A source change requires a newly reviewed pinned policy.

`MODEL_*`, tariffs and existing model budget/context limits apply. Size the context
for the DSL, normalized output schemas, complete OpenAPI and documentation. No
limits are silently raised or truncated. The model service also sanitizes known
credentials. Source fetching uses independent source allowlists and the existing
DNS/IP-pinned transport without auth or redirects. External OpenAPI references
remain unsupported by the validator and produce diagnostics; they are not fetched
implicitly. JSON and bounded, alias-free YAML are supported when the existing
pinned YAML decoder is installed.

Activation fetches current sources and reruns the validator outside SQL. Under the
store source-row lock, it compares candidate state, exact version/hash/digest,
persisted validation and current source/policy revisions. It demotes/promotes in
one transaction and never updates order rows. A failed promotion rolls back the
old active demotion. Rejection cannot reject an active version. A fresh candidate
is required after drift; an old confirmation never auto-recovers capabilities.
Activation history is recorded atomically in `integration_validation.activated_at`.
An explicit ID can execute only after activation; candidates and rejected versions
cannot bypass confirmation. Retained healthy versions remain executable after a
replacement is activated. Installation backfills history for the current active
version only; an older unrecorded activation requires independent recovery evidence.
Invalid candidates stay reportable without entering source-drift inspection.

Module installation removes the scaffold's UNIQUE(store_id,plan_digest) constraint
and creates a nonunique lookup index. Identical plans need distinct candidate IDs
for edit/revalidation; immutable version primary keys/FKs and the one-active-store
index remain enforced. This is intentionally co-located because this assignment
cannot edit shared migration paths, following the model module's install pattern.

## Consumer interface

- `configure(sources)`: operator-only route use; does not activate anything.
- `create(operatorIdentity, request)`, `report(id)`, `list()`, `reject(id)`,
  `activate(exactTuple)`: lifecycle API implementation. Report/source configuration
  are server-only methods; expose them only behind the supplied operator routes.
- `refresh()`: fetch current sources, atomically compare observed revisions and
  suspend changed operations plus transitive dependencies. Called by candidate
  creation, activation and every execution before health checks or store HTTP.
  No scheduler or operator lifecycle action is needed to detect drift on a serving call.
  Observation failure fails that call closed without persisting global suspension.
  Operation comparison includes routes, resolved schemas and documented success
  status-to-schema bindings, so a status-only checkout change is suspended before execution.
- `repository.drift(versionId, [operation])`: server-only runtime fault seam;
  suspends the capability and transitive dependencies, invalidates pending tuples,
  never overwrites an immutable plan or updates an order reference.
- `execute(versionId | undefined, operation, input, principal, trusted, signal, cart?)`:
  server adapters call this with authenticated store/owner context. Undefined
  selects the active version; for existing orders/events, pass the immutable
  persisted integration version explicitly. This gate checks durable capability
  health, invokes the existing PostgreSQL executor/orders policy, and suspends the
  affected capability after incompatible responses. Socket timeout/loss does not
  prove schema drift; the existing executor classifies non-2xx as `upstream_invalid`,
  which conservatively suspends that operation. Trusted auth/replay proof comes from deployment;
  model/request arguments never choose it. Old settlement uses its original
  still-healthy binding or fails closed for durable retry/review.

`serving.ts` connects the existing mounted browser/MCP routes and `app.storeTools`
to this execution gate when the executor module is registered first (the production
loader's alphabetical order). It replaces the exposed store-tools binding and uses
Fastify's supported `preHandler` short-circuit for routes whose handlers captured
the old mount. The shared security hooks run before the adapter. The official MCP
SDK still negotiates initialize/list/call and validates the protocol. Browser
prepare still accepts only a persisted owned cart/revision and verified selected
snapshots; it cannot submit arbitrary items. The existing PostgreSQL orders policy
still enforces payment barriers, fencing, cart checks and durable replay.

New orders/search/detail use the active candidate. Existing order IDs, external IDs
and operation-key replays resolve the stored integration version with owner/store
scope; ambiguous bindings fail closed. Browser replay uses the durable original
normalization even after cart changes or a replacement activation. Old orders and
intents never switch to the new active version. Worker adapters must still pass
their immutable event version explicitly to `execute`.

Server-only `options.execution` can supply auth headers, replay proof and runtime
limits. Production otherwise extracts only these trusted fields from the existing
`EXECUTOR_BINDINGS_FILE`; candidate sources determine destinations and plan. No
model/request field can choose these credentials or replay guarantees. The default
reservation request TTL still comes from `RESERVATION_TTL_SECONDS` (7200).

Documentation comparison retains unchanged paragraphs and attributes changed,
added or removed paragraphs using explicit OpenAPI operation IDs/routes or normalized
capability names, including inherited Markdown heading scope. Old and new scopes
are both considered. Unscoped/shared text and malformed documents conservatively
affect every operation; unambiguous checkout sections preserve healthy search/detail.
This deterministic scope inference cannot establish the semantics of arbitrary
unstructured prose. Documentation never grants executable permissions. Source
revision changes still invalidate pending tuples even when executable scopes are
unchanged. Health only recovers via fresh validation and explicit activation.

The component suite observes source drift through actual source HTTP and calls the
production browser, agent callback and official SDK MCP paths. Search remains
callable while checkout is suspended. Rendered buyer chat still needs its owning
module's runtime evidence; these checks do not claim a browser/chat Live run.

Operator reproduction and mandatory evidence gaps are documented in
[`docs/evidence/integration/README.md`](../../../../docs/evidence/integration/README.md).
