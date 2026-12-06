> Q20 confirms T03 was merged at
> `d61c589b89bbebf5fd227559e17c974475f34105`. No
> operator live probe or verified bundle has been supplied; T16 remains blocked.
> Use `scripts/payment-probe/README.md` in current main for operator instructions.

# Local payment boundary checks — not real MCP evidence

## Q20 continuation — attempt 2

T03 stays open, `checkout=false`, with no real bundle or reviewed MCP mapping.
The T16 prerequisite remains open. Local main at
`4c5678f8368dfd0a86a44df07b01eefb064e863c` contains the T03 merge; its
`scripts/payment-probe/README.md` matches this checkout. No credentials were
searched/read, Kubernetes Secret lookup performed or live payment attempted.
Only owned evidence/documentation changed; no new tests or behavior changes.

Checks used the configured pinned Node 24.11.1 service. The temporary
`COMPOSE_FILE=<compose.yaml>:<volume-only-override>` changes only the dependency
volume name to `t03-q20-a2-check-sohiv4-dependencies`, isolating npm installs.
Validate and component ran sequentially for this task. Other check containers
were observed on the shared Docker host; this was not a dedicated CPU host.
No test assertions, timeouts, suite selection or check configuration changed.

| Executed command | Scope / tested revision | Actual outcome |
| --- | --- | --- |
| `sh scripts/checks/run.sh validate` with the volume-only override | All workspace builds/types/schema compilation; `393612376447cbf22b13cb873ca760d68de212a9` | PASS, exit 0. |
| `sh scripts/checks/run.sh component` with the same override | Full configured suite; `e19ce455592ad52f29214fe8af90f0168cfb8673` | PASS, exit 0: 34 files, 846 tests; start 22:02:56 UTC, duration 209.30s. Includes 105 payment evidence tests and 26 provider tests. |
| Parse status JSON; `git diff --check` | Evidence consistency and whitespace | PASS. |

The earlier failing fixture runtime and executor orders-policy suites passed
all 23 and 54 tests respectively in this run. A subsequent pass does not
establish why the previous run failed. Existing provider regressions assert
checkout is disabled, unverified callbacks produce no financial proof and
missing evidence causes no payment HTTP calls. Ingestion regressions reject
incomplete or mismatched provenance/source records. These local contracts do
not establish live provider guarantees or close T03/T16.

Executable code is identical across both tested revisions and this evidence
update. Historical overlay results below apply only to their recorded revisions.

## Q20 continuation: previous check feedback

Conductor feedback supplied with attempt 2 reports a failed component run:
844/846 tests passed. `dev/fixtures/src/runtime.test.ts` timed out at 5000ms
in the store-b lost-reply replay-after-restart scenario.
`server/src/modules/executor/orders-policy.test.ts` failed the assertion that
at least one concurrent first-order identity allocation fulfilled. These are
outside this assignment's owned paths. The cause is not established; neither
failure is dismissed as a flake or attributed to the payment provider.
The provider's 26 tests passed in that feedback, which does not make the full
suite green. The older passes below apply only to their recorded revisions.

## Attempt 5 operator-channel continuation

Tested task revision: `2bbc975bac143d2b7820221ae468a4d169860097`.
The existing probe/seal/ingest/runner and adapter code are unchanged from
`e6763335c831e213abff06e8456e9e08b4b3fc4f`. This continuation supplies operator
commands and updates configuration/evidence status; no behavioral change or
new application test is claimed. A later README wording clarification and this
verification record do not change executable code.

The human instruction supersedes the earlier missing-endpoint/profile assumption:
operator `k8s-node1`, MCP `https://mcp.yookassa.ru`, test shop `1555147`, Bearer
MCP token, `hack-ukassa/ukassa-yookassa:mcp-token`, backend `PAYMENT_MCP_TOKEN`.
Only the operator can verify the named Secret/key, access and actual test scope.
The authoring run made no Kubernetes or external payment calls and searched for
no credentials. No actual operator bundle/receipt has been received. T03 remains
OPEN, T16 BLOCKED, R04 blocker. Configured notification URL/events are not delivery
or authenticity evidence. See [operator commands](../../../scripts/payment-probe/k8s-node1.md)
and the T22 endpoint/Secret/origin/namespace handoff there.

Compatibility uses the local main ref
`f839069291e8b557fe77ed6fde78c38af5e6400c`. Shared contracts, SDK/package lock,
module ports, app/config and configured checks have no diff against the task
branch. Main does not yet include T03. A temporary archive of main was overlaid
with **only** the owned T03 files for build/component verification; no merge,
branch/config/remote mutation or changes to forbidden checkout paths occurred.
This establishes compatibility with that SHA, not any later unobserved main.

Verification used the configured Node 24.11.1 pinned check service and a fresh
task-owned dependency volume (`t03-a5-check-xj71e2ds`). The COMPOSE_FILE override
changes only that volume name. Runs were sequential to avoid concurrent npm ci.
The historical shared-volume label warning and Fastify deprecation warning are
non-failing; shared resources were left untouched. The task-owned volume and
temporary archives/checkout/overlays/logs were removed after checks.

| Executed command / procedure | Scope | Actual outcome |
| --- | --- | --- |
| `npx vitest run server/src/modules/payment-provider` after `npm ci` in the configured check service | Existing evidence/adapter regressions | PASS, exit 0: 2 files, 131 tests (105 evidence, 26 provider); start 12:26:37 UTC, duration 4.25s. |
| `COMPOSE_FILE=<compose>:<volume-only-override> sh scripts/checks/run.sh validate` | Task revision, all workspace builds/types/schema compilation | PASS, exit 0. |
| Same dispatcher with `component` | Task revision, full configured suite | PASS, exit 0: 10 files, 150 tests; start 12:27:48 UTC, duration 14.44s. |
| Same dispatcher with `validate` in temporary main+T03 overlay | Compatibility build/types/schema compilation | PASS, exit 0. |
| Same dispatcher with `component` in that overlay | Compatibility suite including other merged modules | PASS, exit 0: 20 files, 504 tests; start 12:29:14 UTC, duration 70.45s. |
| Extract 7 Bash blocks from operator runbook and run `bash -n`; parse status JSON | Command syntax and machine-readable status | PASS. No operator/network commands executed. |
| Execute documented `git bundle create/verify`, local fetch and detached checkout by full SHA in a temporary repository | Source transfer procedure | PASS: exact e676333 SHA, clean checkout, no configured remote. No branch/remotes/config changed in the task repository. |
| Execute the runbook's credential conversion snippet using synthetic stdin on host Node 22 | Private token file handling, not Kubernetes/MCP | PASS: correct JSON and 0600 mode, exclusive creation rejects overwrite, empty/malformed/short/whitespace-token inputs fail without token output. Four invalid inputs tested. |
| CLI startup with missing inputs under pinned Node24 SDK dependencies | Import/usage failure compatibility, no network | PASS: probe/seal/ingest each import pinned dependencies and return expected exit 2 with the generic usage failure, no stdout or network. |
| `git diff --check` | Owned documentation diff | PASS. |

No local pass establishes actual MCP correlation/idempotency/recovery, upstream
retry behavior, status/refund authentication, callback authenticity or payment
expiry. Obtain the actual operator artifacts and separate trusted receiver
receipt, ingest, then review and bind only proven mapping. Missing guarantees
remain specific required observations in [status.json](status.json). No alternate
payment path or new approval gate is added; independent tasks continue.

The following report is historical. Its statements about missing endpoint/profile
and access questions describe the prior run and are superseded by the attempt-5
human instruction and operator-channel status above.

## Historical implementation checks

Recorded implementation revision:
`eed63f9f20bdf34913612ec6712534b0681bb608`.
These checks validate local code and deliberate fake seams. No real provider
bundle/endpoint/runner/profile/credential mount was supplied and no external
payment was attempted. T03 remains open, T16 blocked and R04 a blocker.

This continuation requires source-linked independent expiry observations.
The 15 new regressions were added before implementation. Two focused runs of
the old implementation reproduced 12 behavioral failures (119 passed / 131
payment tests); the second run isolated expiry identity from status/recovery
observations. The old implementation incorrectly accepted detached/request-only
payment deadlines, split or duplicated references, missing returned payment
identity, deadlines from another payment/correlation/Money, and unsourced or
provider-derived reservation deadlines as structurally complete.

The fix requires returned ID/correlation/exact Money/status/deadline from one
successful actual create or mapped reconcile result, plus one independently
source-referenced store reservation observation. Regressions also preserve
calendar validation, original MCP text JSON support and independent equal
payment/reservation deadlines. These are structural checks; actual authentication
and expiry semantics still require real observations and reviewed mapping.

Earlier create/repeat/conflict/status/recovery/refund, pagination, redaction,
receipt/inventory/path, transport replay/redirect and unavailable-adapter
regressions remain in the focused/component suite. No unknown/incomplete read
can produce failed_to_create. No fake/mismatched callback can produce a verified
snapshot while the contract remains unavailable.

Verification uses the repository's pinned Node 24.11.1 image through Compose.
A temporary COMPOSE_FILE override changes only the dependency volume name to
`t03-payment-check-izveic`, avoiding other tasks' npm ci. Source is streamed as in
the configured dispatcher. No repository manifest/configuration, shared dependency
volume or shared network was changed. The task-owned dependency volume and
exact temporary archive/override/logs were removed after checks.

| Executed command | Scope | Actual outcome |
| --- | --- | --- |
| `npx vitest run server/src/modules/payment-provider` after `npm ci` in the configured check service, before implementation | Payment suite with new expiry regressions | Expected behavioral RED, exit 1: 12 failed, 119 passed. Initial run 21:59:48 UTC; refined identity-isolation run 22:00:30 UTC, duration 7.54s. |
| `npx vitest run server/src/modules/payment-provider` in the same service after implementation | Focused provider/evidence regressions, pinned Node 24 | PASS, exit 0: 2 files, 131 tests (105 evidence, 26 provider). Start 22:01:30 UTC; duration 9.69s. |
| `sh scripts/checks/run.sh validate` with temporary volume-only COMPOSE_FILE override | All workspaces build/typecheck and schema compilation | PASS, exit 0. |
| `sh scripts/checks/run.sh component` with the same volume-only override | Full configured component suite | PASS, exit 0: 10 files, 150 tests, including all 131 payment tests. Start 22:03:26 UTC; duration 27.45s. |
| `node --check scripts/payment-probe/bundle.mjs` | Host Node 22 script syntax only | PASS, exit 0. Supported-runtime behavior is covered by the pinned Node 24 checks above. |
| `git diff --check` | Patch whitespace | PASS. |

Prior `763cb80` checks passed configured validate/component (135 total tests,
116 payment tests) and focused checks (116 payment tests). That continuation
added 26 create/repeat/conflict regressions with/after implementation and did
not claim preimplementation RED. Earlier check history is retained in Git at
`ca745f9`, `5536509` and preceding owned-path commits. Compose emits pre-existing
network/volume-label warnings; those shared resources were left untouched.

Exposed MCP resources and resource templates were empty; no payment runner tool,
operator attachment, explicit permitted test profile or scoped credential mount
was supplied. No credential search, external payment or Kubernetes Secret operation
was attempted. The excluded access question was queued without waiting; the
existing no-access assumption remains. Independent work continues without a new
approval gate or alternate payment route.

No local pass establishes actual MCP correlation/idempotency/recovery, upstream
retry behavior, status/refund authentication, callback authenticity or payment
expiry. Supply the artifacts listed in [status.json](status.json) and follow the
[probe runbook](../../../scripts/payment-probe/README.md).
