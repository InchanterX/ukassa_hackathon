# Current T06 verification

Implementation revision: `18c030b` (attempt 4, following `a9c126c`, pipeline
auto-checkpoint `98bc111` and the earlier conditional/default fixes). Finite domains intersect
all supported sibling constraints; impossible or unsupported combinations reject
before effects. Conditional clauses retain every sibling and selected branch.
Applicable OpenAPI `default` responses still participate in success proof;
complete `2XX` or all 100 explicit success statuses make default error-only.
`current-source.sha256` identifies
the exact owned TypeScript sources and runtime smoke script checked in the Node24
copied checkout. Documentation-only commits after that run do not change these
tested sources. Reproduce the source identity from repository root:

```sh
sha256sum -c docs/evidence/experiment/current-source.sha256
python3 docs/evidence/experiment/provenance.py --check
```

| Executed command / scope | Actual outcome |
| --- | --- |
| `sh scripts/checks/run.sh validate` | Repeated in attempt 4 at 21:53:48 UTC: environment/setup failure, exit 2. Daemon bind mount did not expose this checkout, `sh: can't open 'dev/checks/entrypoint.sh': No such file or directory`. No application validation ran through this wrapper. |
| `sh scripts/checks/run.sh component` | Repeated at 21:53:49 UTC: same environment/setup failure, exit 2. Not a behavioral RED or pass. |
| Node24 copied checkout, before the fix: `npx vitest run server/src/modules/plan/schema.test.ts` | Behavioral RED at 21:48:17 UTC, exit 1: 21 failed / 22 passed. Twenty unsafe candidates reached the effect gate without throwing; one compatible Unicode length case was rejected. This run used the initial 43 tests, after correcting response fixtures to contain unused impossible required fields. |
| Same Node24 checkout, final sources: `npx vitest run server/src/modules/plan` | Pass at 22:00:50 UTC: 216 tests / 4 files, exit 0. Includes all 138 preceding tests and 78 new schema tests. Rejections assert zero effect callbacks; diagnostics identify source or operation/step/field and capabilities stay disabled. |
| Same checkout, `sh dev/checks/entrypoint.sh validate` | Pass, exit 0: locked `npm ci`, contract generation, all workspace typechecks/builds and JSON Schema compilation. |
| Same checkout, `npm run component` | Pass at 22:01:37 UTC: 222 tests / 8 files, exit 0. Of these, 216 exercise plan behavior; six are existing scaffold/consumer/build tests. Existing Fastify FSTDEP023 deprecation warnings occurred in scaffold app tests. No assertions were skipped/weakened. |
| Same checkout, `npm prune --omit=dev && node docs/evidence/experiment/runtime-smoke.mjs` | Pass on Node v24.11.1, exit 0: module imports and valid JSON plan validates after pruning. YAML package is absent; YAML source returns its explicit unavailable-decoder diagnostic before the effect seam (effects=0). |
| `python3 docs/evidence/experiment/provenance.py --check` | Pass: all 125 historical source blob hashes/sizes and lock inventory match. No historical code executed. |
| `sha256sum -c docs/evidence/experiment/current-source.sha256` | Pass on host and in the tested copy: all 12 entries match. |
| `git diff --check` | Pass. |

Because daemon bind mounts are unavailable, the configured entrypoint/scripts
were run unchanged in a disposable container fed the checkout over stdin. The
new tests were first run against the previous proof, then the fixed sources were
copied into this same isolated workspace. Reproduce the final checks with:

```sh
tar --exclude=.git --exclude=node_modules --exclude='server/dist' \
  --exclude='web/dist' --exclude='dev/fixtures/dist' --exclude=.orchestra \
  --exclude=HANDOFF.md -cf - . |
docker run --rm -i node:24.11.1-alpine sh -c \
  'mkdir -p /workspace && tar -xf - -C /workspace && cd /workspace && sh dev/checks/entrypoint.sh validate && npm run component && npm prune --omit=dev && node docs/evidence/experiment/runtime-smoke.mjs'
```

Observed Node image repository digest: `node@sha256:682368d8253e0c3364b803956085c456a612d738bd635926d73fa24db3ce53d7`. This identifies the check runtime, not a released application image.

No checkout manifests, dependencies, generated shared files or forbidden paths
were edited by these container checks. Build/generation/pruning modified only the
disposable copy. There was no push, remote/config change or publication.

## Observable contracts covered

- Product outputs must prove every required typed field, enum/constraint and
  absence of unknown normalized fields. Invalid/malformed OpenAPI schema types,
  routes/methods, unsafe paths, unknown/missing request/output fields and optional
  or invalid pointers fail before the effect callback.
- Duplicate steps, self/forward refs, external/cyclic schema refs, untrusted code
  fields/transforms, duplicate JSON keys (including escaped aliases), invalid
  Unicode and byte/depth/expression/step/time/branch bounds are rejected.
- Estimate → reserve passes only when **both** mutations bind the original key
  to real fields with trusted evidence. Missing/literal/model-input/wrong-field/
  false request bindings, missing guarantees and mismatched types have zero
  effect calls and step/field diagnostics. Body/query/header bindings are covered.
- Capabilities must match operations and the trusted dependency graph. A disabled
  prerequisite or cycle blocks enablement. Source bytes include whitespace in
  their SHA-256; plan hashes normalize JSON key ordering/number syntax under
  RFC8785. Tests use known digest/serialization vectors, not only self-comparison.
- Payment and refund expressions are independently validated. Missing
  refund_output, untyped/free order_status, unknown or contradictory outcome,
  incomplete refusal reason, fabricated literals and unreviewed field/enum
  mappings suspend the candidate before effects. Runtime ack checks cover both
  result values, fulfilled+committed and cannot_fulfill+released/expired+reason,
  wrong event IDs, missing/outage data and refund separation.
- Schema proof preserves root conditionals and intersected bounds, rejects
  unknown optional field types passed through open objects, and requires proven
  oneOf exclusivity rather than treating overlapping alternatives as anyOf.

The original tests were added after the initial implementation. An initial
regression exposed acceptance of a required response field without a declared
schema; implementation was fixed.
Later schema self-review found ignored root conditions/weak intersections and
unproven oneOf exclusivity; focused regressions now cover them. Test setup defects
were also corrected: shared mutable schema objects contaminated later fixtures,
and the YAML serializer initially emitted aliases that this bounded decoder
explicitly rejects. Fixtures now isolate their schemas and the positive YAML
case disables alias emission; a separate negative alias case asserts rejection.
None of those setup failures is reported as an application behavioral RED.

Attempt 2 added 16 regressions **before** the corrective guard, covering root and
allOf conditions with contradictory `const` siblings: enum, type, minLength,
maxLength, pattern, allOf, anyOf and oneOf. Complete JSON Schema evaluation
selects `else`, permitting fulfilled+released; normalized runtime validation
rejects that exact fixture response. Previously the proof selected `then` using
only const and allowed the effect callback. The attempt-2 run recorded 16 failures
before the guard and 122 passing plan tests after it; that was a preceding run,
not substituted for current execution. Those regressions still pass now; the
guard rejects every discriminator sibling before choosing branches. A single
supported const condition and existing payment/refund/state
combination tests continue to pass. No general conditional evaluator was added.

Attempt 3 added 16 cases **before** the default-response fix: ten inline/referenced
default responses with incomplete payment/refund output, unknown refund result,
fulfilled+released or cannot_fulfill without reason; two defaults without a JSON
schema; complete default-only and explicit-200-plus-default responses; and two
cases where `2XX` or all 100 explicit success codes make default error-only. The
explicit 200 schema stays complete in each adversarial case; an unlisted HTTP
201 would select the unsafe default. The preceding attempt-3 run recorded 13
failures / 49 passes before the default fix, then 138 plan tests passing. Those
are historical executions of preceding revisions; all regressions were rerun
on the current sources in the table above. The fix includes applicable
defaults in the existing bounded response proof, including local response refs,
and rejects all unsafe cases before the callback. This is static validation
evidence; no actual HTTP 201 was sent or observed.

## Attempt 4 proof scope and review regressions

The initial 43 schema tests were written and run before implementation. The
remaining 35 were added during/after the repair; no prior RED is claimed for
those additions. The final suite retains the 16 discriminator-sibling and 16
default-response cases from the first two review findings, plus direct request,
response and default regressions for the last const/enum finding. An independent
AJV evaluates the impossible finite request fixtures; their expected domains
come from JSON Schema conjunction semantics, not from the proof implementation.

| Combination | Supported behavior or explicit refusal |
| --- | --- |
| Scalar const + enum + type | Intersect all constraints; include integer/number assignability. Empty domains reject, never a vacuous pass. Boolean/null ignore inapplicable numeric/string bounds as JSON Schema requires. |
| Finite scalar + bounds | Filter by inclusive/exclusive numeric bounds and Unicode code-point min/max length; audited money/currency patterns may also constrain strings. Compatible and contradictory cases are covered. |
| Supported allOf/union intersections | Preserve constraints during merging; unions still require proven oneOf exclusivity. Impossible alternatives conservatively reject the entire candidate. |
| if/then/else | A single required property with scalar const-only condition; any discriminator sibling, including compatible enum/type, rejects rather than being ignored. Source domain is validated before selection. Complete allOf clause siblings and nested selected branches are processed. |
| Finite consumers | enum_map, decimal currency scale, branch selection, disjointness and ordinary source→target proof all use the same checked domain with the validation work/deadline tick. Source enum narrowing before a reviewed refund enum_map is exercised. |
| Nested schemas | Check unused properties, items and additional-property schemas. Detect crossed lengths, numeric/exclusive bounds, integer gaps and closed-object property bounds. Properties alone never prove object type. |
| Composite finite values | Object/array const/enum explicitly refuse. Object/array literal expressions continue to use structural proof. |
| Unsupported combinations | Finite format/multipleOf/other unrecognized siblings or compositions that cannot be normalized; arbitrary regex; format with length/pattern; formats outside date-time/uri; multipleOf; uniqueItems=true; Boolean subschemas (false if/then/else/items included) reject before effects. Closed additionalProperties=false remains supported. |
| OpenAPI responses | Retain applicable default coverage and local response refs. Identical schema declarations in the same source document share one proof, preserving the fixed work/branch ceilings. Distinct unsafe defaults still reject. |
| Reference/dialect scope | Refuse schema $id resources and unsupported schema/OpenAPI dialects. A nested resource regression would otherwise resolve an integer ref against the containing OpenAPI's string definition; no resolution-scope interpretation is guessed. |

An intermediate proof repair exceeded the fixed work ceiling for the existing
100-explicit-status positive fixture. Identical response schemas are now proved
once; no budget or assertion was raised. All 100 status codes still participate
in deciding whether default can cover a success. Checks remain conservative;
this is not a general JSON Schema satisfiability/implication evaluator.

## Limits of this evidence

Zero HTTP effects are asserted at the public validation gate using a deliberate
fake HTTP seam. This repository snapshot has no HTTP executor/integration/worker
implementation to wire or observe; those consumers must call the gate, inject
its validated binding, persist intents/fingerprints and validate runtime results.
This task does not prove a running executor, network allowlist, PostgreSQL
transactions, financial transitions, host isolation or end-to-end effects.

Operation purpose, idempotency guarantees, acknowledgement field semantics and
dependencies are trusted integration configuration. Their evidence references
are checked for presence and mapping consistency, not fetched or independently
confirmed by the validator. Unsupported/undemonstrable schemas fail closed.
Runtime maps/response bytes/deadlines, immutable paid version/reservation context,
lease fencing and ack/state atomicity remain with their assigned owners.

YAML decoding uses the existing pinned root development dependency only when
needed. Production packaging that wants YAML inputs must retain/promote that
pin; JSON input and module startup were verified without it. Runtime contracts
JSON files must be shipped at the expected repository-relative paths. Neither
manifest promotion nor packaging changes are owned by this task.

Historical Python/in-memory/Fake/loopback results remain historical only.
Live A/B generation, actual payment MCP, deployed exports/public HTTPS and current
real HTTP execution are **not_verified** here. See `AUDIT.md` for missing material.
