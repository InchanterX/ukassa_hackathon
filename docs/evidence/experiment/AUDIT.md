# Experiment audit — source evidence only

Audit target: `fa0422e3278e9a02dc1fe5ec4b44b4127f707c52`, tree
`6a826931e311988901b92aee1522ad4ae40c5e3c`.
The commit is available in local Git; experiment directories are absent from the
current checkout. Its own change is a historical demo PUBLIC_ORIGIN/manifest
update, not a validator implementation commit. The tree contains four experiment
lineages. `source-inventory.json` inventories **all 125 experiments/* blobs** by
Git object, byte count and source-byte SHA-256, with direct and locked dependency
versions for the latest lineage. Reproduce without executing historical code:

```sh
python3 docs/evidence/experiment/provenance.py --check
```

The main inspected lineage is
`experiments/9eed6e74-b0a2-4dc1-b1e5-b686be52acac/` (below, `E/`). Its
`PROTOTYPE.md` identifies copies of earlier HTTP/MCP experiments and explicitly
reports **inconclusive** for real model generation of B followed by operator
confirmation and public MCP execution. Sibling source blobs are retained in the
inventory to distinguish those copies; they are not independent replications.

## Findings and transfer limits

| Area | Historical source and observed behavior | Transfer to current TypeScript contract |
| --- | --- | --- |
| DSL/schema | `E/demo/plan.py:38`: strict Pydantic models for input/step/literal binding, bounded steps/path, projection, mutation inventory, conditions and capability/unsupported coverage. `:156`: validates inputs, prior-step refs, outputs and every mutation replay field. | Transfer finite data expressions, strict fields, sequential proof and before-network rejection. Historical names/types differ: `idempotency_key`, integer prices, five tools, no EventOperation/refund_output/context/map/current normalized schemas. It is not a compatible plan export. |
| OpenAPI | `E/demo/plan.py:102`: inline subset, 100000 serialized-byte limit, GET/POST, explicit fixture path prefixes, no `$ref` or server destinations. | Current source hashes must use original bytes, not historical serialized dictionaries. Do not copy fixture-specific route names or assume external refs/network policy are solved. |
| Idempotency | `E/demo/plan.py:198`, `E/demo/shop.py` replay parameter inventory and synthetic shop replay storage; `E/demo/tests/test_plan.py` checks original key on both estimate and allocation POSTs, absent/wrong keys and decoy GETs. | Transfer validation of every actual mutation field, including calculate_estimate. Replay dictionaries/fixture contracts do not prove durable production deduplication, crash recovery or real store guarantees. Current caller must provide reviewed evidence for actual fields. |
| Executor | `E/demo/executor.py:10–108`: explicit loopback origin, server-injected auth, redirects disabled, trust_env false, 5-second HTTP timeout, bounded response bytes, schema checks and affected-operation drift comparison; sequential calls use declared operations. | Useful separation of plan and transport. Loopback-only restrictions are experiment-specific and do not implement production DNS/IP/metadata/rebinding policy. The elapsed duration is recorded, not a hard aggregate execution deadline. Journal/result/replay state is in memory. No durable financial/intent/fencing transaction or provider reconciliation. |
| Generator | `E/demo/generator.py:70–183`: fake fixtures explicitly identified; backend Live seam has bounded requests/retries/response bytes, JSON-only prompt/schema and cache/quota. Strict duplicate-key parsing and credential-echo rejection are implemented. | A prompt is not a sandbox. Provider code and mocked tests are compatibility preparation, not proof of actual Live inference. Process quota/cache resets on restart; current durable budgets are separately owned. |
| Candidate/activation | `E/demo/app.py:67–71,132–146,221–241`: in-memory versions and active pointer, exact immutable ID/hash tuple and spec drift check on confirm. | Transfer explicit review/activation tuple and preserve-previous-active behavior. No PostgreSQL concurrency, persistence or cross-replica guarantee follows. One shared operator credential is not the current Argon2id/role/session model. |
| Diagnostics/auth | `E/demo/diagnostics.py`, `E/demo/tests/test_coverage_new.py:100–147` and `test_http_mcp.py`: server-side operator checks, buyer result scope, redacted rejected candidates, Origin/HTTP boundary cases. | Redaction deliberately loses literal/prose/unsafe identifier data and is not universal DLP. Auth scheme, ownership and production network access require current implementation and tests. No secrets or runtime export contents were copied into this audit. |
| Payment/events | `E/demo/app.py:266–270`: `/integrator/test-payment` calls `shop.synthetic_event`; no real payment MCP. The five-tool historical DSL has no typed payment/refund ack mappings or current state.md combinations. | Cannot establish payment creation, financial success, reservation commit/refusal, outbox atomicity, RefundAck, or current EventOperation validation. These are new current contracts. |

## Tests and dependencies

Inspected historical tests include `test_plan.py` (schema/ref/route/type/output,
mutation binding, synthetic stock state), `test_generator.py` (mock provider
requests, bounds and missing credentials), `test_coverage_new.py` (controlled
missing/duplicate/unknown/rejected candidates), `test_http_mcp.py` (loopback HTTP,
MCP calls, explicit activation, replay and buyer/operator boundaries),
`test_origin.py`, `test_bootstrap.py`, `test_artifacts.py` and `tests/ui.cjs`.
The provider tests explicitly label HTTP mocks; controlled `mode=live` responses
cannot be relabeled as real Live model output. Fake A/B fixtures are hand-authored.
UI simulation is not rendered browser/accessibility verification.

Historical `PROTOTYPE.md` records 89 Python tests passing (three dependency API
warnings) and a UI simulation pass in its previous runs. **Those suites were not
executed in this task and are not current passes.** The original TypeScript suite
was written after initial implementation; its current execution, attempt 2
conditional-proof regressions, attempt 3 default-response regressions and
attempt 4 conjunctive finite-domain regressions are recorded in
`CURRENT_CHECKS.md`, distinguishing tests written before and after each fix.
No historical RED or new historical rerun is claimed.

`E/demo/pyproject.toml` pins Python `>=3.12,<3.13` and direct dependencies
FastAPI 0.121.3, FastMCP 2.13.3, HTTPX 0.28.1, jsonschema 4.25.1,
uvicorn 0.38.0, pytest 9.0.1, pytest-asyncio 1.3.0 and PyYAML 6.0.3.
`uv.lock` has 65 package records, including MCP 1.22.0 and Pydantic 2.14.4.
`Dockerfile.check` pins Python and uv images by digest and installs with
`uv sync --frozen`. The lock and Dockerfiles are source provenance, not proof
that historical images/packages are still obtainable or vulnerability-free.
The historical Python dependencies were not installed or migrated. Current
validation uses existing pinned AJV, yaml and canonicalize dependencies; no
manifests, lockfile or new security dependencies were changed.

## Exports and unavailable material

`E/demo/app.py:272–293` implements protected attachment exports:

- `/exports/configuration` exports the active snapshot, configuration,
  generation metadata, version ID and historical hashes.
- `/exports/report` exports versions/generations, runtime package versions,
  current-buyer calls, MCP protocol and a rolling 200-call shop trace, explicitly
  labeling `hypothesis_outcome=inconclusive`, fake provenance and limitations.

These are **export-producing source routes**, not archived generated exports.
The 125-file inventory contains fixtures/source/manifests, no captured confirmed
configuration, real B Live response, operator activation tuple, public MCP trace,
payment MCP tool inventory/call, real payment/refund result or registry build
attestation. No such external material was supplied to this task. Export content
must be tied to source/image, source-byte hashes, plan tuple, actual generation
mode and transport before it can establish a later result. A report's `mode=live`
flag alone is insufficient because controlled tests use that mode too.

The commit's `.orchestra/demos/demo-32dc846bf8af517e8afb8231f05fb74b/1/deployment.yaml`
references a registry image by digest. This audit inspected the manifest reference
only; it did not pull that image, attest source-to-image identity, contact a
published URL or obtain deployed exports. No publication or deployment was
performed. Historical processed dictionaries were hashed with sorted Python
JSON, which is not the required source-byte hash/RFC8785 provenance of the new
contract (notably float and Unicode key-order semantics differ).

Current Live A/B generation, production HTTP executor gate wiring, real payment
MCP, durable PostgreSQL effects, published HTTPS and export provenance remain
**not_verified** by this task. Historical source availability resolves the
source-access gap only. It never upgrades the historical Live-inconclusive
result or in-memory/fake/loopback evidence to a current operational pass.
