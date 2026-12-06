# Real payment MCP evidence

T03 is open and T16 checkout is blocked pending a real, reviewed evidence bundle.
The operator channel is now specified: `k8s-node1`, MCP
`https://mcp.yookassa.ru`, test shop `1555147`, Bearer MCP authentication.
The operator checks namespace `hack-ukassa`, Secret `ukassa-yookassa`, key
`mcp-token`; backend env reference is `PAYMENT_MCP_TOKEN`. Secret existence,
scope and access have not been verified. Musician has no Kubernetes Secret
access. These references authorize the operator workflow, not credential lookup
in the authoring environment. No token value is supplied or requested.

Follow the [k8s-node1 commands](k8s-node1.md) for source retrieval by exact SHA,
discovery, private credential conversion, capture and redacted artifact return.
Existing probe/seal/ingest remain the capture path; they do not prove a provider
contract until actual observations arrive and pass review.

Use the existing operator artifact/attachment channel, or an already authorized
network runner. No new approval flow or alternate payment route is introduced.
Run with Node 24 and the repository's locked dependencies (`npm ci`). The probe
uses the pinned `@modelcontextprotocol/sdk` Streamable HTTP client. Other actual
transports/authentication mechanisms require an observed change to this probe;
there is no direct API or fixture fallback.

## Operator runner

Keep profile, secret, capture and review directories outside the checkout. Use a
clean committed checkout so `sourceRevision` identifies the probe source. The
operator's private profile JSON must contain:

| Field | Required meaning |
| --- | --- |
| `endpoint` | Explicit authorized HTTPS MCP endpoint, no credentials/query/fragment. The capture records only its nonsecret label. |
| `endpointLabel` | Nonsecret service label, no URL or credentials. |
| `profile` | `{mode:"test", id:<permitted profile>, storeId:<test store>}`. The label alone is not proof that credentials are test-scoped. |
| `origin` | `{kind:"operator-run" or "authorized-runner", runnerId, authorizationRef}`. Reference existing runner/operator authorization, never its secret. |
| `proxyPolicyRef` | Artifact documenting actual proxy retries, timeouts, redirects and boundaries. A label alone is not proof. |
| `authorizedTools` | Exact explicitly authorized tool names, including `create_payment` and actual observed read/refund tools. No automatic execution from tool descriptions. |
| `timeoutMs` | Integer 100–60000 per request; at most 50 explicit steps. |
| `steps` | Operator-authored calls described below. An empty array captures discovery only, which is incomplete evidence. |

A step has `id` (unique lowercase letters/digits/hyphens, excluding reserved `http-` and `tools-list-` prefixes), `tool`, exact
`arguments`, and an optional public `scenario` label. Every `create_payment`
step must provide `binding:{keyPointer,correlationPointer}`: JSON pointers into
the **actual** arguments identifying the stable key and correlation. No external
argument names, metadata, idempotency headers or signature scheme are assumed.
Use the actual tools/list schema. The probe refuses calls absent from that list.
Changed arguments under the same key produce `local_conflict` before network;
identical repetitions occur only as separate explicit operator steps.
Discovery must finish before any call. The probe refuses empty/repeated cursors
and duplicate tool names; ingestion requires the full connected chain from the
cursorless first request through the final page. An unrelated terminal page does
not establish completeness.

The supported credential file is a regular nonsymlink private file (0600 or
0400), containing only `{"bearerToken": <scoped runtime value>}`. Its value is
read in-process, never passed in arguments or exported. Mount it read-only via
the authorized runner's secret mechanism. Supply a test-store/tool-scoped grant;
no cluster/Secret lookup occurs. If actual MCP auth differs, supply its contract
and adapt the probe within scope; do not broaden credentials or guess headers.

```sh
node scripts/payment-probe/probe.mjs /run/payment/profile.json /run/secrets/payment-probe.json /run/payment/capture
```

The native fetch wrapper restricts requests to the configured endpoint, forces
`redirect:error`, bounds each request, records JSON-RPC requests/HTTP outcomes,
and blocks any second SDK tools/call POST under one step. SDK SSE reconnection
has `maxRetries:0`; OAuth retry is not configured. This is a local boundary,
not proof about upstream SDK/proxy/provider guarantees. The recorded boundary
must be compared with the authorized runner's proxy/provider traces.

To inject a lost response, set `fault:"drop-response"` on an explicit create
step. After receiving HTTP headers the probe discards the response and throws;
it does not decode or trust that result. The application outcome is `unknown`.
Subsequent explicit authenticated read/recovery and repeat steps must demonstrate
one actual effect via independent provider/MCP ledger evidence. A discarded HTTP
200, a repeated equal amount, or a single returned ID is insufficient. No
automatic recovery tool or additional create is selected by the script.

A completed capture contains `trace.json` and a SHA-256 manifest. The probe
suppresses raw failures; failed setup/transport is exit 2, never proof of absence
of an effect. If a capture cannot be sealed, preserve private runner diagnostics
in the operator environment and supply a separately redacted failure artifact.

## Supplement and seal observations

Supply a separate redacted review directory with `trace.json` (additional real
provider effect-count, proxy, callback and reservation observations),
`observations.json`, and `mapping.json`. Supplementary events use unique IDs,
UTC `time`, a descriptive `layer`, a nonsecret source/artifact reference and the
actual redacted source result. Keep the underlying artifact in the trusted
channel; normalized self-assertions do not prove provider behavior.

Each observations property has:

```json
{
  "outcome": "observed",
  "explanation": "Describe what the referenced real observation establishes and its limits",
  "refs": [{"role": "role below", "eventId": "actual-trace-event", "pointer": "/result/actual-field", "value": "exact referenced value"}]
}
```

These roles are **local evidence vocabulary**, never assumed MCP wire fields.
Pointers must match actual schema/input/result/trace values. Embedded MCP text
JSON remains a redacted string. To reference one of its fields, set `pointer`
to that actual string (for example `/result/content/0/text`) and add
`jsonPointer` for the field within its decoded JSON (for example `/refunds/0/id`).
`value` must equal that decoded field exactly. This also works for mapping
references; invalid JSON or a missing field fails ingestion. No detached
normalized record replaces the original SDK envelope.

| Property | Required referenced roles |
| --- | --- |
| `correlation` | `key`, `inputCorrelation`, `correlation`, `providerPaymentId`, `money`, `status` |
| `idempotency` | `originalKey`, `repeatedKey`, `originalProviderId`, `repeatedProviderId`, `effectsBefore`, `effectsAfter` |
| `changed-args` | `originalArgs`, `changedArgs`, `originalKey`, `changedKey`, `outcome`, `networkRequests` |
| `lost-response` | `lostOutcome`, `recoveredKey`, `recoveredCorrelation`, `recoveredProviderId`, `effectsBefore`, `effectsAfter` |
| `retry-boundaries` | `proxyPolicyRef` |
| `status` | `providerPaymentId`, `correlation`, `money`, `status`, `authentication` |
| `refunds` | `partialRefundId`, `fullRefundId`, `partialPaymentId`, `fullPaymentId`, `partialMoney`, `fullMoney`, `partialStatus`, `fullStatus`, `completeness`, `pagination`, `missedNotificationRecovery`, `authentication` |
| `callback-authenticity` | `genuineOutcome`, `fakeOutcome`, `mismatchedOutcome`, `authentication` |
| `payment-expiry` | `providerPaymentId`, `correlation`, `money`, `status`, `paymentExpiresAt`, `reservationExpiresAt` |

`correlation.key` and `inputCorrelation` reference the arguments of one successful
`create_payment` call. Its returned `correlation`, `providerPaymentId`, `money`
and `status` reference that same actual result; input and returned correlation
must match exactly. `mapping.create.tool` must identify `create_payment`.
No input-only echo or detached summary establishes returned payment identity.

Idempotency references two distinct, ordered `create_payment` requests with
identical whole arguments. `originalKey` and `repeatedKey` reference their
respective inputs, and `repeatedProviderId` references the successful repeated
call's result. `originalProviderId` references either the successful original
result or, when that original response was lost, its mapped authenticated
recovery read **before** replay. A single repeated result cannot stand in for
both original and repeated identities. `lost-response.recoveredKey` references
the lost call's input; its recovered ID/correlation reference one successful
mapped read after that lost call. Independent effect-count observations and
review of actual retry guarantees remain required; source linkage does not
authorize a replay by itself.

For `changed-args`, reference the whole original/changed argument objects and
their keys from actual ordered create events. The original arguments must match
the idempotency scenario. `outcome` and `networkRequests` must reference the
same actual changed-call event, with `local_conflict` and zero network requests.
Partial argument objects, detached conflict summaries and duplicated identity/
outcome references fail ingestion even if their values and hashes agree.

Effect counts are independently observed counts for the same attempt/key before
the original create and after repetition/recovery; their difference must be one.
Payment expiry roles `providerPaymentId`, `correlation`, `money`, `status` and
`paymentExpiresAt` reference returned fields from one successful actual
`create_payment` or mapped `reconcile` call. Its ID/correlation/exact Money must
match the observed attempt. A detached deadline, input echo, result from another
tool/payment, duplicated role or fields split across reads cannot establish
expiry. Original MCP text JSON references are supported here too.
`reservationExpiresAt` has one reference into `/result/...` of a separate
supplementary event with `layer:"store-reservation"`, UTC `time`, unique `id`,
and a nonsecret `sourceRef` identifying the actual store observation artifact.
Retain the underlying redacted store result in that event and the source artifact
in the trusted channel; a provider field or application TTL is insufficient.
Both dates must be calendar-valid UTC timestamps. Independently observed
deadlines may coincide; independence concerns their sources, not inequality of
their values. Authentication and actual expiry semantics still require review.
Read traces must show correlation and exact Money, not an amount-based search.
Status `providerPaymentId`, `correlation`, `money` and `status` roles must each
reference a returned field in the same successful MCP call to the mapped
`reconcile` tool. Recovery `recoveredProviderId` and `recoveredCorrelation`
must likewise come from one successful call to that tool. References must be
unique per role. Matching request arguments, detached operator summaries,
create results or fields split across reads cannot replace those returned
records. The read's authentication still requires underlying source evidence
and review; these source checks alone do not authenticate a provider.
Refund evidence must include external partial/full results, pagination exhaustion
and recovery after a missed callback. Each refund's ID, payment ID, Money and
status must reference the result of a successful actual MCP call to the mapped
refund read tool. Both payment IDs must match the correlated payment; the two
records may come from one result or separate pages. An operator summary cannot
replace these records. Authentication, pagination exhaustion and recovery still
need their underlying source evidence and review; matching IDs and hashes alone
do not establish those guarantees. Refund creation is not exposed by this
probe or the buyer adapter. Use operator-supported external test operations.
Callback traces must show valid verification (or authenticated-read wakeup),
forged payload rejection/wakeup with no snapshot, and mismatched ID/Money rejection.
Payment expiry must originate in the provider and be observed separately from
the store reservation deadline; it must never be copied from session/reserve TTL.

`mapping.json` has `create`, `reconcile`, `refunds`, `verifyNotification` entries.
Each entry records actual `tool`, `authenticationEvidence` (artifact reference),
and `fields` keyed by normalized capability, each `{eventId,pointer}` with optional
`jsonPointer` for a field inside actual MCP text JSON. Callback
mapping may identify the actual authenticated-read tool if callbacks are wakeups;
a native signature contract requires actual verification traces and an extension
to the mapping checker if it uses no tool. Nothing assumes direct API metadata,
headers, signatures, decimal conversions or refund completeness.

```sh
node scripts/payment-probe/seal.mjs /run/payment/capture /run/payment/review /run/payment/bundle
```

Sealing verifies the original trace hash and redacted supplementary files,
recomputes SHA-256 for every file, and preserves source/probe/SDK/transport/profile.
It does not manufacture observations. Review all redaction before attachment:
credentials, cookies, signatures, token fields and full URL paths/queries are
removed; stable IDs/keys, exact Money/currency/status and nonsecret URL hosts
remain. Arbitrary unknown secrets in free text still require operator review.
Secret overlap with a protected ID/key/Money/status field fails capture instead
of silently changing evidence, including fields inside embedded MCP text JSON.

## Attachment ingestion and provenance

Transmit the final directory through the normal Orchestra attachment/artifact
mechanism. The trusted receiver supplies a **separate** receipt with
`manifestSha256`, `profileId`, `runnerId`, `artifactRef` and
`channel:"orchestra-attachment"` or `"authorized-runner-artifact"`. These values
must come from that channel, not an untrusted file inside the bundle. This is a
trust boundary, not a cryptographic signature scheme. The current CLI accepts
that trusted receipt file; it cannot authenticate an attachment service itself.

```sh
node scripts/payment-probe/ingest.mjs /run/payment/bundle /run/payment/trusted-receipt.json
```

Exit 2 means invalid/incomplete evidence. Exit 0 means only
`complete_for_mapping_review`, always `checkout:false`. Ingestion checks receipt
binding, metadata, exact file inventory/hashes, safe regular filenames/files,
size limits, redaction, real MCP list/call structure, referenced values, repeated
identity, one-effect counts, loss boundary, changed-args rejection, retry counts,
status/refund/callback/expiry coverage and mapping references. Successful list
and call events require correlated HTTP success responses; tool results require
the MCP content envelope. The discarded response must belong to the same create
call recorded as unknown, and recovery must be a successful noncreating read.
It cannot prove that an untrusted report is live merely because its hashes agree.
An operator must supply real authenticated traces and their trusted provenance; ordinary
contract review then binds those observations in `payment-observed.md` and the
adapter. The script never switches capabilities or writes a verified flag.

No supplied evidence means T03 stays open, T16 blocked and financial ACs remain
unverified. Sessions, integration, orders, UI, outbox, fixtures, packaging and T24
preparation continue independently.
