# T09 integration evidence and operator Live runbook

The production lifecycle adapter is implemented in
[`server/src/modules/integration`](../../../server/src/modules/integration/README.md).
The required Live A/B observation is **not_verified**: this workspace has no
operator-provided runner/bundle or observed real model traces. No Secret lookup or
credential access is assumed. Synthetic component results establish local behavior
only. This runbook implements the human Q12 instruction to prepare an operator run
without stopping independent implementation.

Attempt 3 results are recorded in [`attempt-3-results.json`](attempt-3-results.json).
The continuation addresses both drift review findings: explicit documentation
operation/route/capability sections now suspend only affected capabilities and
transitive dependents, and every serving execution observes sources before health
checks or store HTTP. Shared/ambiguous docs changes remain conservative. The
integration-owned adapter connects existing browser routes, agent callbacks and
official SDK MCP to the dynamic gate without modifying executor-owned files.

Tests observe checkout drift without manual refresh, source-fetch outage/recovery,
MCP response faults and revocation, and browser prepare/replay/cancel through a
replacement activation. Old orders and operation-key replay keep the stored binding;
a new owner's order uses the replacement. These are PostgreSQL/HTTP component
observations, not a real model run or rendered chat evidence. The two documentation
regressions were observed failing before fixes. Serving tests were added after
implementation. An initial typecheck failure and a new test's invalid second-order
setup were corrected; the orders policy and assertions were not weakened.

Final required `validate` and `component` commands passed on implementation
revision `8bb9ede`. Component ran 662 tests across 26 files, including all 23
fixture-runtime tests. Focused server typecheck and 29 owned tests also passed.

Historical attempt 2 status/schema drift results remain in
[`attempt-2-results.json`](attempt-2-results.json); earlier observations remain in
[`offline-results.json`](offline-results.json). Their mount-bound-consumer and
all-docs-suspension limitations are superseded by this continuation. The earlier
fixture timeout cause remains unverified; fixtures and global timeouts were unchanged.

## Local checks and observable contracts

From the repository root, using the checked-in pinned Node 24 Docker runner:

```sh
sh scripts/checks/run.sh validate
sh scripts/checks/run.sh component
```

For the focused suite after the wrapper installs locked dependencies:

```sh
tar --exclude=.git --exclude=.orchestra --exclude=node_modules --exclude=dist --exclude='.env*' --exclude=HANDOFF.md -cf - . |
  docker compose -p ukassa-check --profile check run -T --rm --no-deps --entrypoint sh checks -c \
  'tar -xf - -C /workspace && npx vitest run server/src/modules/integration'
```

The suite uses isolated real PostgreSQL 17 schemas and synthetic protocol responses.
It checks every operator resource against guest/revoked sessions and missing/foreign
mutation Origin; A/B model request payloads and exact returned DSL; header mappings;
immutable edits and invalid reports; each exact-tuple field; source/policy revision
races; concurrent activation and rollback after promotion failure; source/response
drift and transitive dependencies; source observation through HTTP; mounted buyer
serving paths and revoked cached agent callbacks; retained order FKs; forbidden execution of
unconfirmed/rejected versions; and source URL/address/redirect restrictions.
Failures assert payloads, capability states and forbidden HTTP/DB effects.
`runner.test.ts` additionally executes a copy of the exact operator runner against
a deliberately scripted HTTP substitute. It checks A/B edit/reject/activation
traces, credential redaction and `not_verified` status, including retained failure
evidence with no activation after model failure. It provides no Live evidence.

Earlier implementation runs observed behavioral failures before fixes for
invalid-candidate drift inspection, unconfirmed execution, and stripped header
mappings. The inherited tests were already implemented. Two inherited failures
were fixture defects: an explicitly undefined optional policy field was not
canonicalizable JSON, and a docs allowlist mismatch prevented the metadata-address
case from reaching the address guard. Fixes preserve those checks' intended scope.

## Operator prerequisites

Use disposable synthetic-only installations A and B of the **same actual app image
and source revision**, each with its own PostgreSQL/Redis/store scope and HTTPS
origin. Run the normal shared migrations before startup. Permit source destinations
separately from API destinations. Set `allow_internal_addresses` only when the
synthetic store is internal; metadata addresses remain denied. Sources must be
bounded JSON or alias-free YAML OpenAPI 3.1 with local refs; source fetches send no
auth, cookies or redirects. Do not feed real customer data to this scenario.

Use the existing authorized operator mechanism to supply application credentials;
this task does not authorize reading Kubernetes Secrets. The backend needs the
following environment/mount configuration:

| Setting | Operator value |
| --- | --- |
| `PUBLIC_ORIGIN`, `STORE_ID`, `DATABASE_URL`, `REDIS_URL` | Actual profile-specific HTTPS/store/database/limiter settings |
| `MODEL_URL`, `MODEL_NAME` | Permitted real OpenAI-compatible endpoint, `deepseek-chat` |
| `MODEL_API_KEY_ENV` | Name of injected key variable, default `MODEL_API_KEY` |
| `MODEL_API_KEY` (or selected variable) | Inject from the existing scoped Secret, never a command argument or committed file |
| `TARIFF_INPUT_USD_PER_MILLION`, `TARIFF_OUTPUT_USD_PER_MILLION` | Actual configured nonzero tariff, decimal strings |
| `INTEGRATION_POLICY_FILE` | Read-only path to the reviewed policy JSON described below |
| `EXECUTOR_BINDINGS_FILE` | Optional existing trusted execution mount: integration takes only server auth headers, reviewed replay proof and runtime limits from its config; active model-generated candidates supply the plan and destinations. Omit for a synthetic store needing none of these. Never put this file in a model prompt or runner bundle. |
| `CONTEXT_MAX_TOKENS`, `MODEL_MAX_OUTPUT_TOKENS` | Explicit model-supported sizes for complete sources plus schemas; suggested initial synthetic profile: `128000`, `16384` |
| `SESSION_MAX_TOKENS`, `SESSION_MAX_USD`, `TURN_MAX_SECONDS` | Explicit operator budget/time; suggested initial synthetic profile: `1000000`, `5`, `120` |

Limits are conservative UTF-8 byte estimates plus framing, not a provider tokenizer.
If the complete sources exceed the configured context or endpoint's supported
limits, retain the stopped result and adjust the documented profile; never truncate
sources or replace the answer with a static plan. Set the runner HTTP timeout above
the backend turn limit (`INTEGRATION_LIVE_TIMEOUT_MS=150000` for this profile).

The shared model boundary transports generation as structured JSON
`{"plan_json":"<the complete generated integration-plan JSON>"}`. The candidate API
still returns the decoded DSL, checksum, API version, digest and diagnostics.
Do not send fixture plans as requested model answers. The backend supplies reviewed
operation purposes/idempotency/acknowledgement mappings and dependencies as constraints;
source text/model claims cannot grant new permissions.

## Prepare the reviewed policy and non-secret bundle

For each profile, independently review real synthetic source docs/behavior. Create
a JSON policy with `openapi_sha256`, `docs_sha256`, `operationPolicy` and optional
`dependencies` (the shape is `ValidationContext` in
[`plan/types.ts`](../../../server/src/modules/plan/types.ts)). Each mutating step
needs the documented header/query/body idempotency field and an evidence reference.
Event mappings require separate payment and refund acknowledgement evidence,
including typed fulfillment/reservation outcomes and refusal reason. Missing proof
must produce diagnostics and block activation.

Compute `openapi_sha256` from the exact served source bytes. Compute `docs_sha256`
from UTF-8 bytes of `JSON.stringify([{url,text},...])` in configured URL order;
no docs means the exact two bytes `[]`. For files captured without rewriting bytes:

```sh
node --input-type=module - /run/integration/openapi.json /run/integration/docs.json <<'JS'
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
for (const path of process.argv.slice(2)) {
  console.log(path, createHash('sha256').update(await readFile(path)).digest('hex'));
}
JS
```

`docs.json` must already contain the exact fetcher serialization, without a trailing
newline. Mount the reviewed policy in each backend at `INTEGRATION_POLICY_FILE`.
Changes require a new pinned policy and candidate. This is server configuration,
not an API field supplied by the browser or model.

Prepare `/run/integration/bundle.json` outside the repository. Replace the illustrative
HTTPS names and provenance below with the actual runner values. It contains no secrets:

```json
{
  "synthetic_only": true,
  "source_revision": "ACTUAL_GIT_COMMIT",
  "image_ref": "ACTUAL_LOCAL_SOURCE_REF_OR_REGISTRY_DIGEST",
  "profiles": [
    {
      "name": "A",
      "origin": "https://a.operator.test",
      "operator_cookie_env": "INTEGRATION_OPERATOR_COOKIE_A",
      "sources": {
        "store_api_url": "https://store-a.operator.test",
        "openapi_url": "https://store-a.operator.test/openapi.json",
        "docs_urls": ["https://store-a.operator.test/docs"],
        "allowed_api_urls": ["https://store-a.operator.test"],
        "allowed_source_urls": ["https://store-a.operator.test"],
        "allow_internal_addresses": false
      }
    },
    {
      "name": "B",
      "origin": "https://b.operator.test",
      "operator_cookie_env": "INTEGRATION_OPERATOR_COOKIE_B",
      "sources": {
        "store_api_url": "https://store-b.operator.test",
        "openapi_url": "https://store-b.operator.test/openapi.json",
        "docs_urls": ["https://store-b.operator.test/docs"],
        "allowed_api_urls": ["https://store-b.operator.test"],
        "allowed_source_urls": ["https://store-b.operator.test"],
        "allow_internal_addresses": false
      }
    }
  ]
}
```

## Inject sessions safely and execute

Sign in using the normal separate operator login on each disposable installation.
Use the existing authorized credential helper to write a private runner env file at
`/run/secrets/ukassa-integration-runner.env`, mode `0600`, containing
`INTEGRATION_OPERATOR_COOKIE_A` and `INTEGRATION_OPERATOR_COOKIE_B` with their full
`__Host-ukassa-operator=...` cookie pairs. The cookie values are never printed or
committed. Do not put credentials in command history, CLI arguments, traces or
bundle JSON. The runner needs operator sessions only; the **model API key stays in
the backend's existing Secret injection**, never in this runner or browser.

Run from the repository root with Node 24 and normal certificate verification. For
a private CA, supply its public certificate via `NODE_EXTRA_CA_CERTS`; do not disable
TLS verification. The following command contains paths and non-secret parameters only:

```sh
umask 077
INTEGRATION_LIVE_BUNDLE=/run/integration/bundle.json \
INTEGRATION_LIVE_TIMEOUT_MS=150000 \
node --env-file=/run/secrets/ukassa-integration-runner.env docs/evidence/integration/live-runner.mjs
```

The runner changes sources, generates a candidate through the real configured model,
reads its protected report, edits into a new invalid candidate, rejects it, verifies
that the old active ID was preserved, rejects a bad digest, activates the exact
validated tuple, and rejects the rejected tuple. It records HTTP contract payloads,
responses, status codes, request digests, times and all generated/edited/activated
tuples under `docs/evidence/integration/live/<run-id>/`. It refuses profiles without
synthetic-only provenance, distinct A/B sources and separate app origins. Review
protected reports before sharing artifacts. Failed generation stops before activation;
inspect the recorded diagnostics and create a fresh candidate after fixing sources
or policy. Failures are retained and exit nonzero.

Successful operator scenarios alone leave mandatory Live status `not_verified`.
Collect real model request/result traces through the operator's approved redacted
transport capture (bodies only; exclude Authorization, cookies and all Secret data).
Correlate the OpenAPI hash and decoded `plan_json` digest to the activated tuple.
The application intentionally does not log raw prompts/responses or protected reports.
The separate model runner described in
[`docs/evidence/model/README.md`](../model/README.md) checks model protocol compatibility;
it does not substitute for this lifecycle generation or its activated mappings.

## Mandatory evidence still required

| Observation | Evidence | Current status |
| --- | --- | --- |
| Real model generates A/B candidates | Model endpoint/profile and sanitized real request/result traces; different source hashes; exact candidate digests | not_verified |
| Edit/reject/exact activation A/B | Runner `operator-http.jsonl` and `summary.json`, retained source revision/image ref and exact tuples | not_verified |
| Activated A single prepare / B calculate then allocate | Store HTTP traces through the normal owner-bound MCP/store consumer, both B POSTs bound to the original key, original estimate passed to allocation | not_verified |
| Scoped drift preserves buyer chat/search | Consumer runtime traces plus capability reports and old order refs; local tests cover the integration execution gate | not_verified |
| Payment/refund typed event mappings | Real activated-plan outputs for fulfilled+committed, refusal+released/expired+reason, duplicate ack, outage/lost ack, malformed outcome and refund ack | not_verified |

Do not label the complete Live criterion passed until these traces have actually
been observed and reviewed. Preserve failures and distinguish local scripted checks
from a real model run. Record an actual published image digest only when one exists;
a local source ref is sufficient for implementation checks.

The integration module now bridges the mounted executor browser/MCP routes and
`app.storeTools` to `integration.execute`. Source observation occurs before each
execution, so it needs no operator lifecycle action or scheduler to block changed
contracts before store HTTP. The production loader registers executor before
integration; custom embeddings must retain that order. Financial workers still
supply the stored original integration version explicitly. Local checks exercise
browser checkout, official SDK MCP and agent callbacks; rendered buyer chat remains
unobserved. Old versions without recorded activation history fail closed.
Documentation paragraphs use explicit operation IDs/routes/capability names and
inherited Markdown headings for scope; changed old/new scopes are combined. Shared,
unattributable or malformed changes remain conservative. OpenAPI operation/schema/
status and runtime faults suspend affected capabilities and their transitive
dependents. Observation outage blocks that call without persisting a global fault.
Existing executor non-2xx errors are classified as `upstream_invalid` and
conservatively suspend that operation; socket timeout/loss remains unknown.
