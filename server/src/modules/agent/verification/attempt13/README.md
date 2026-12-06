# Attempt 13: verification of the supplied scoped implementation

Received source: `28aca21cbe25ec9d029eaa66e290272f6cea580b`, tree
`ac2e67a0d94d264df488a5bafbf1e0c083e198dc`. This is exactly the T13 revision
supplied by the human. Orders prerequisite
`996e0d343de350681db77fbed351dffd9c884edd` is an ancestor and matches local
`origin/main`. The supplied task remote-tracking ref also matches the received
HEAD. No branch restoration, rebase or repeated Orders/runner patch was needed.
The task/main diff contains only `server/src/modules/agent/**`.

This continuation adds verification evidence only. Runtime and test code is
unchanged from the received revision. Attempt 12's interface-conflict documents
and failing probes are historical; they do not describe the current implementation.
The archived attempt 10 failure checked `bcbc7c168b9f831a380e2600909571f9dc220302`,
not this source, and is not evidence of a current agent defect.

## Observable contracts covered by the registered production dialogue tests

| Contract | Regression and plausible fault detected |
| --- | --- |
| Local exclusion belongs only to its source product | `limits a local exclusion to soup through prepare and consent` accepts onion/null/opaque drink composition, asserts separate policy items, version proof and consent, then rejects forbidden soup drift. Detects basket-wide flattening or dropped durable soup constraints. |
| Unknown composition remains unsafe for a restricted product | `refuses the same uncertain or forbidden ingredients on the restricted soup` rejects null/opaque/onion soup before versions/prepare/payment effects. Detects weakening composition checks while fixing scope. |
| Explicit global exclusion covers every item | `applies explicit global exclusion to every item, including the drink` rejects an onion drink and asserts zero prepare/payment effects. Detects treating a global exclusion as local or another product. |
| Unattached scope must be clarified | `clarifies unattached scope after reload and Buy without changing position identity` asserts no tool calls before scope resolution, resolves global/local answers, and checks persisted item IDs, budget and exclusions. Detects guessing scope, bypass through Buy or lost pending state. |
| A short answer retains the active request | `retains a local exclusion and identities after missing fulfillment is clarified` restores state, answers delivery, retains local exclusions/IDs and completes separate consent without payment. Detects defaults or loss of source scope across turns. |
| Distinct positions cannot silently collapse | `does not silently merge distinct request positions selecting the same product and variant` refuses before cart binding/version/payment. Detects merging conflicting source positions. |

These registered tests use the production chat route, ModelService,
StoreRepository, OrdersService and executor policy with real isolated PostgreSQL
schemas. Model transport, catalogue tools and Redis limiter are controlled seams.
They do not prove Live model/store compatibility or browser rendering.
The broader component check also retains prior fixture, quantity, positive
attribute, composition, injection, consent, ownership and bounded-run tests.

Q16 remains unchanged: preparation and consent go through OrdersService;
unavailable payment creation is reported as unavailable. No success stub or
provider bypass was introduced. The prepared Live dialogue scenario remains
`not_verified` without an authorized real model runner and activated store bundle.

## Checks

Results are recorded after completion in `checks.summary.txt`. Complete combined
stdout/stderr is retained losslessly in the corresponding `.log.gz`; `.exit`
files contain the actual shell exit status, without a pipeline masking failures.
Both exact standard commands captured the received source before this evidence
folder was added. These artifacts are the only committed changes in this run.
