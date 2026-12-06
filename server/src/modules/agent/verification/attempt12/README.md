# Attempt 12: ingredient scope interface blocker

Received checkout: `10c0ab268ba0a560d8e04f71c578924e69feca90`, matching the supplied
attempt 11 handoff. The older attempt 10 archived failure checked
`bcbc7c168b9f831a380e2600909571f9dc220302`; it is not evidence about this checkout
or the new scope finding. Prior implementation, assertions, targeted fixture
timeouts, dependency-volume isolation and Q16 are preserved.

The requested scope fix is **blocked**, not implemented. The human explicitly
requires reporting an OrdersService interface conflict rather than editing
unowned files or silently losing the restriction. No runtime/parser/registered test changes
or substitute checkout path were introduced.

## Exact conflict

| Location (unchanged source) | Observable constraint |
| --- | --- |
| `server/src/modules/orders/policy.ts:17` | `RequestPolicy` has only basket-wide `excluded_ingredients: string[]`; `items` are normalized IDs/variants/quantities. |
| `server/src/modules/orders/policy.ts:27` | The runtime schema sets `additionalProperties: false` both at the root and on items. Neither `items[].excluded_ingredients` nor a root `item_exclusions` map is accepted. `requestPolicy` throws `request_incomplete` / `invalid_request` at line 36. |
| `server/src/modules/orders/service.ts:35`, `repository.ts:149` | Actual public `OrdersService.editCart` delegates to repository validation before SQL. A TypeScript cast cannot bypass that schema. |
| `server/src/modules/orders/repository.ts:264` | Preparation currently forwards `policy.items` directly as normalized `PrepareInput.items`; an item-field extension must project IDs/variants/quantities here rather than leaking policy metadata into the store wire schema. |
| `server/src/modules/orders/policy.ts:63`, `:80` | `verifyProducts` and `verifySnapshot` apply the same exclusions to every product and line. |
| `server/src/modules/orders/service.ts:45`, `:104`, `:126` | Preparation and subsequent consent/payment revalidation use that persisted policy. A check only in the agent candidate loop cannot express or preserve local scope at these boundaries. |

For `два супа без лука и три морса, доставка`, the existing independent ledger
retains both products, but flattens `лука` into one list (`agent/request.ts:49–73`).
`agent/dialogue.ts:138` applies it to the drink as well; line 149 passes its aliases
to the common order policy. A drink with onion or unknown composition is wrongly
rejected although only the soup is restricted. Removing that list would instead
lose the required soup restriction from durable order revalidation.

`probe.mjs` demonstrates the public schema and service rejection with no database
access, then demonstrates the overbroad product checks and why dropping the list
is unsafe. It uses real built policy/service/extractor functions; a sentinel pool
rejects any attempted database access. This is a bounded **interface diagnostic**,
not PostgreSQL integration, a successful production dialogue regression or Live
evidence. It is intentionally outside automatic test discovery and does not
replace, disable or weaken any existing test.

## Required external prerequisite and continuation

The Orders owner must expose a durable per-product/variant exclusion policy in
`RequestPolicy` and its runtime schema, alongside explicit basket-wide exclusions.
For example, optional `items[].excluded_ingredients` could hold local exclusions;
the existing root list could retain global semantics. This is a proposed shape,
not an approved or implemented contract. An item-field approach also needs the
normalized wire projection at `orders/repository.ts:264`; a separate scoped map
must reject references outside the policy's product/variant items. Both `verifyProducts` and line checks in
`verifySnapshot` must use global plus the matching item's local exclusions.
The effective constraints must survive cart bindings, immutable version proofs,
reload, prepare and consent/begin revalidation. Unknown composition must block
the restricted product, without requiring unrelated products to prove absence.
Supported ingredient forms and conservative unknown-component behavior must also
hold on subsequent order checks, not only initial agent selection.

Once that interface is available, the agent work remains:

1. Retain exclusions with source clause/product scope in the independent ledger;
   distinguish explicit `во всём заказе исключить лук` from local exclusions and
   unresolved scope. Preserve the existing product, quantity and headcount ledger.
2. Verify candidates against global plus their own local exclusions, keeping the
   conservative composition vocabulary. Map clause scope to normalized product
   and variant IDs when passing the policy to `OrdersService.editCart`.
3. Persist an unresolved scope question and merge a short answer after reload,
   preserving other products, quantities, composition, budget and fulfillment.
4. Add production dialogue regressions using the existing controlled model/store
   seams and real PostgreSQL: restricted soup with onion/opaque drink succeeds;
   restricted soup with onion/null/opaque composition fails before prepare;
   explicit global exclusion rejects either restricted product; ambiguous scope
   asks before prepare; short answers retain scope; inspect cart policy and version
   proof, Buy and consent revalidation as well as absence of payment effects.

Those new scope regressions have **not** passed. Existing fixture checks can pass
while this finding remains; they do not establish scope correctness. Live remains
prepared / `not_verified`; no payment success stub or direct provider path exists.

## Executed evidence

Both diagnostics ran with Node 24 in disposable Docker workspaces and distinct
dependency volumes, with the unchanged production implementation from received
HEAD. Commands executed inside each streamed repository copy:

```sh
npm ci
npm run build
node server/src/modules/agent/verification/attempt12/probe.mjs
```

Actual exit **0** means the interface limitation was reproduced, not that scope
works: both scoped policy shapes are rejected by the public service with
`request_incomplete` / `invalid_request`; database access count is zero. Flattened
constraints wrongly reject the drink; dropping them accepts forbidden soup.

```sh
npm ci
npm run generate
node server/src/modules/agent/verification/attempt12/run-production-probe.mjs
```

This materializes `production-scope.ts.fragment` inside the existing production
dialogue harness in the disposable copy, runs `npx vitest run
server/src/modules/agent/dialogue.test.ts -t 'attempt12 scope'`, and restores the
original harness bytes in `finally`. The source checkout's harness is unchanged.
The focused filter selects only the eight new scope diagnostics; the 64 existing
dialogue cases are still enabled and exercised by the separate standard check.
The fragment is prepared desired-behavior coverage pending the prerequisite,
not an alternate acceptance suite. Persistent-policy and consent assertions after
an earlier failed assertion were **not reached** and are not claimed as evidence.

Actual exit **1**, 6 failed / 2 passed / 64 filtered out, duration 10.19s:

| Scenario | Actual versus required |
| --- | --- |
| Local soup exclusion with onion, null or opaque drink composition (3 cases) | `stopped`, expected `completed`; assertion at disposable `dialogue.test.ts:594`. |
| Explicit `Во всём заказе исключить лук` | `quantity_required`, expected `ingredient_excluded`; assertion at `:610`. The global phrase is incorrectly parsed as another product clause. |
| Unattached `два супа и три морса, без лука, доставка` | `completed`, expected `composition_ambiguous` without preparation; assertion at `:618`. |
| Local exclusion after reload and short fulfillment answer | `stopped`, expected `completed`; assertion at `:630`. |
| Unknown composition on the restricted soup (2 cases: null and opaque component) | `composition_unknown`, no order version/payment/prepare effects: passed. |

The initial diagnostic run had the same counts, but its tuple-form case data
unwrapped arrays into strings. The fragment was corrected to named records and
rerun with valid normalized ingredient arrays/null; the results above refer to
that corrected run. The initial log is retained separately and is not the scope
evidence. No implementation was changed between these runs. These are behavioral
assertion failures, not installation errors or Fastify warnings.

Exact `sh scripts/checks/run.sh validate`: actual exit **0**. Contract generation,
typechecks, workspace builds and schema compilation passed.

Exact `sh scripts/checks/run.sh component`: actual exit **0**, 37 files / 921 tests
passed, duration 224.32s. This includes all 64 original production dialogue cases.
No FAIL / Failed Tests / Failed Suites / Unhandled Errors / Unhandled Rejection /
Uncaught Exception markers occur in its complete log. Passing existing checks
does not close the six new observed scope failures.

Complete stdout/stderr is retained losslessly in the corresponding `.log.gz`
archives; each decompression was compared byte-for-byte. `.exit` files preserve
the actual exits captured immediately after each command, without a pipeline.
`production-scope.failures.txt` retains the corrected FAIL/assertion/stack traces
and summary without repeating passing tests. That full diagnostic log also has
no Unhandled Errors / Unhandled Rejection / Uncaught Exception markers. The
initial invalid-case-data diagnostic log is explicitly named
`production-initial-invalid` and is not the authoritative reproduction.

`source.txt` identifies the received baseline SHA/tree and verifies unchanged
runtime/test/interface file hashes against that commit. Owned diagnostic artifacts
were present during checks; the complete checkout was not a clean baseline tree.
Subsequent documentation/log commits do not change the checked runtime, registered
tests or probe sources. `raw-logs.sha256` records uncompressed log hashes;
`checksums.sha256` covers retained artifacts. Original logs and exits are also
available at `/tmp/agent-attempt12-*.{stdout-stderr.log,exit}` in this workspace.

No scope implementation or Live success is claimed. Conductor retains scheduling,
cross-owner work assignment, standard checks, review and acceptance.
