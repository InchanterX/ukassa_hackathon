# T07 evidence: model adapter and durable budgets

Audience: integration/dialogue owners and the later operator verification runner. Scope is the
production adapter and execution boundary, not acceptance of model-generated store mappings,
checkout or the full buyer flow. Implementation entrypoint and integration guidance:
[`server/src/modules/model/README.md`](../../../server/src/modules/model/README.md).

The mandatory Live model observations below are **not_verified**. No real operator endpoint
profile, scoped Secret injection, runner execution or provider traces were supplied. Preparing a
runner and passing synthetic/offline checks do not establish DeepSeek endpoint compatibility.
Adapter code completion is independent of those later mandatory observations (SPEC boundaries).

## Reproduction

Use Node 24, locked dependencies and a compiled server (`npm ci`, then `npm run build`). The
operator supplies a disposable PostgreSQL 17 database with shared migrations already applied,
Redis, a permitted model endpoint, and the scoped model API key through its existing Secret ref.
No cluster Secret lookup or new credential permission is implied. Supply the actual configured
tariff. No secret values belong in commands, evidence, prompts or this repository.

The runner consumes `DATABASE_URL`, `REDIS_URL`, `MODEL_URL`, `MODEL_NAME=deepseek-chat`,
`MODEL_API_KEY_ENV` (default `MODEL_API_KEY`) and the two `TARIFF_*_USD_PER_MILLION` values from
that operator environment. Use a Git checkout or set `EVIDENCE_SOURCE_REVISION` to its actual
source commit when the runner image omits Git metadata. It uses the actual production `ModelService`, PG reservations and
Redis limiter, creates fresh synthetic session scopes, and removes only its own records/keys
in `finally`. Capture output before investigating a failure; cleanup failure is explicit.
It performs read-only synthetic tools and never creates orders, reserves or payments.

Run from the repository root in the operator runner with the configured environment:

```sh
CONTEXT_MAX_TOKENS=64000 MODEL_MAX_OUTPUT_TOKENS=8192 node docs/evidence/model/run-live.mjs generation-a > docs/evidence/model/live-generation-a.json
CONTEXT_MAX_TOKENS=64000 MODEL_MAX_OUTPUT_TOKENS=8192 node docs/evidence/model/run-live.mjs generation-b > docs/evidence/model/live-generation-b.json
node docs/evidence/model/run-live.mjs dialogue-pizza > docs/evidence/model/live-dialogue-pizza.json
node docs/evidence/model/run-live.mjs dialogue-soup > docs/evidence/model/live-dialogue-soup.json
```

Named profile: `deepseek-chat-synthetic-live-v1`. The artifact records the **actual** endpoint,
model, source revision, exact limit/tariff profile, bounded sanitized HTTP request/response
messages, tool calls, usage and outcomes. Header values, credentials, cookies and runtime
session/run identities are excluded. Generation explicitly uses a larger documented context and
output profile for complete OpenAPI/schema documents; dialogue uses ui-agent defaults. Default
context accounting is conservative UTF-8 bytes plus framing, not a provider tokenizer benchmark.
Inspect and retain sanitized failure artifacts; a nonzero exit never becomes a pass.

## Mandatory scenarios and expected observations

| Scenario | Inputs and expected trace | Status |
| --- | --- | --- |
| generation-a | `dev/fixtures/openapi/store-a.json` raw SHA256; real POST to recorded model endpoint; function `read_sources`; synthetic OpenAPI and integration/store tool schemas; final `json_object` integration-plan v1 accepted by JSON Schema. One-step prepare source must inform the candidate. | not_verified |
| generation-b | Same image/model profile, distinct `store-b.json` SHA256; real function `read_sources`; final schema-valid candidate from B's calculate-estimate + reserve source. No static fixture plan is sent as the requested answer. | not_verified |
| dialogue-pizza | Exact ui-agent request: pizza without mushrooms, two kvass, pickup, budget `120000` RUB minor. Real tool calling reads synthetic catalogue/details, selected products' ingredients verified by `get_product`; final JSON preserves quantities/budget/fulfillment/exclusions. | not_verified |
| dialogue-soup | Exact changed request: two vegetable soups without celery, three mors, delivery, budget `180000` RUB minor. Ingredient checks come from detail tools. Final JSON must change products, quantities, budget and fulfillment; pizza/kvass/pickup defaults fail validation. | not_verified |

Generation runner validates structured output shape only. Integration owner must additionally
run semantic DSL validation, source-bound idempotency guarantees, typed BusinessAck/refund_output
mappings, rejection/edit/activation and Live A/B store traces; these remain mandatory separate
evidence. Dialogue runner proves model extraction/tool compatibility only. Store-confirmed total,
reservation, consent, unknown/error UI and payment acceptance require the later product runner.
These synthetic tools provide no payment or fulfillment success evidence.

## Offline observable contracts

`client.test.ts` drives the real HTTP transport against a loopback server and faults the external
seam deliberately. It checks request payload, structured validation, named tools/argument types,
truncation/refusal/size errors, no hidden retries/redirect, input/context denial before I/O,
fail-closed limiter results, redaction of known and structured unknown credentials, successful
normalized tool history, failure without a following success completion, timeout and cancellation.

`budget.test.ts` uses real PostgreSQL and Redis, independent pools and isolated schemas. It checks
atomic competing token/cost reservations, exact tariff arithmetic and settlement idempotence,
conservative debit after restart/lost usage, provider overrun, twelve-step shared counter,
owner/store/session/machine guards, operator accounting, durable reservation before HTTP with no
SQL lock held across I/O, shared Redis burst denial/outage, module registration and a real
processing intent surviving cancellation and later resolving through the existing recovery API.

Tests were added after implementation. No prior behavioral RED is claimed. Initial fixture
failures were a USD string with thirteen decimal places (contract allows twelve) and an expired
credential fixture violating `expires_at > issued_at`; corrected fixtures retain the original
boundary/expiry assertions.

## Observed check results

[`offline-results.json`](offline-results.json) records commands, source snapshot, environment,
exit codes, scope and limitations. The dedicated Node 24 runner passed full workspace
`npm run validate` and the complete component suite (18 files / 373 tests), including 41 focused
model checks. A scripted loopback runner exercise passed all four scenarios (two generation
HTTP exchanges each, three dialogue exchanges each) and verified own-data cleanup; it is
explicitly **offline plumbing**, using static scripted responses, not Live generation evidence.
The unconfigured runner correctly returned `not_verified` with a nonzero exit and no traces.

The required repository wrappers were executed. Shared `check_node_modules` was concurrently
mutated by other check containers: validate encountered npm `ENOTEMPTY` and later missing `tsc`;
component suffered worker startup failures. Those wrapper executions remain blocked/environment
failures, not passing results. The separate runner streamed the same checkout into a private
`/workspace` tmpfs and installed its own locked dependencies; its full checks passed. No shared
check scripts, volume, dependencies, remotes or configuration were changed to hide the failure.
