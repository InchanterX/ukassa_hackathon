# Orders authority

`createOrdersModule()` is discovered by the existing module loader. It uses the
shared PostgreSQL pool, security runtime, executor and logical-order lock. Its
co-located schema is installed under the existing migration advisory lock. No
network runs inside an orders transaction.

T13 can import `OrdersService` from `server/src/modules/orders/index.ts` or use
`app.orders`. Derive `owner: Identity` from authenticated server context, never
model/browser input. Q14/Q15 remain in force: chat owns cart interaction; there
is no temporary cart-edit HTTP endpoint.

- `editCart(owner, cartId, cartRevision, selections, requestPolicy): Promise<Cart>`
  accepts owner-bound selected snapshot IDs and quantities. The policy describes
  the current product/variant IDs, quantities, ingredient exclusions, fulfillment
  and optional Money budget. CartItems persist selected ID/name/quantity/unit
  price for reload; those display prices never prove checkout freshness. Ownership,
  stale revisions, inconsistent selections and pending mutations fail atomically.
- `pendingVersion(owner, orderId): Promise<UnpreparedVersion | undefined>` exposes
  the current edited request to server consumers. It contains its own immutable
  version ID, logical order ID, previous prepared version ID, cart ID/revision,
  request policy and `preparation_required: true`. It has **no snapshot, total,
  external order ID, reserve or consent proof**. It is not a `PrepareOutput`.
- `prepare(owner, browserPrepareInput, tools)` binds the cart to its logical order,
  checks current products, and delegates mutations to the durable executor. A
  stable operation key and requested fulfillment are required. The reserve TTL
  defaults to 7200 seconds; actual store expiry is authoritative and independent
  of provider payment expiry. A successful prepare creates a genuinely new store
  snapshot and store-confirmed reserve, supersedes the pending request, and needs separate consent.
- `consent(owner, orderId, versionId, decision, tools)` records confirm/decline
  independently of payment. Confirm revalidates store composition, Money,
  fulfillment, store version and reserve outside SQL, then rechecks under the
  logical-order guard. Decline makes no external call. Old buttons and unprepared
  request IDs fail after an edit; no decision or financial effect is recorded.
- `verifyForConsent(owner, orderId, versionId, tools, signal?)` remains a
  compatibility port but rejects unprepared requests with `reprepare_required`
  **without tool calls**. The five store tools cannot quote a separate edited
  request without preparing a reserve. `get_order(A)` cannot certify B, including
  policy-only edits. The previous inherited-snapshot verification path is removed.
- `beginAttempt(owner, orderId, attemptInput, tools)` checks owner, current request,
  consent, version/fingerprint/Money, integration, reserve, pending intents and
  the logical financial barrier. It commits an attempt before provider I/O via
  shared persistence. The payment owner sends only for `inserted === true`; a
  key replay retains the original attempt and never authorizes another create.
- `startPurchase(owner, cartId, cartRevision, {kind:'new_purchase', operation_key})`
  requires explicit independent-purchase intent. It starts an empty request with
  a separate logical ID and separate consent. Never invoke it automatically after
  a conflict. Omitting the logical ID in prepare resolves the existing binding.

Ingredient policies without `constraint_version` retain the original basket-wide
`excluded_ingredients` semantics and original matching rules. They are never
upgraded in place or re-fingerprinted. New policies use `constraint_version: 1`:
every item requires a unique, stable `request_item_id` and an explicit local
`excluded_ingredients` array; the root array still holds global exclusions.
Mixed/partial formats and duplicate product/variant selections are rejected.
Selections must carry the same item IDs and match the corresponding product,
variant and quantity. Display names and list order do not bind restrictions.
New scoped policies use the same conservative ingredient vocabulary for selection,
prepare, consent and payment revalidation. Unknown composition blocks only items
with effective exclusions. Policy metadata persists in existing JSONB drafts and
proofs; only normalized product/variant/quantity is sent to the store. No SQL or
contract migration is required, and existing immutable proofs stay unchanged.

An edit persists B in the immutable `orders_cart_drafts` table. It never clones
A's order version, lines, fulfillment, total, products or reservation. Shared
`logical_orders.current_version_id` remains the last **prepared** version A until
actual prepare succeeds. The pending request has a separate ID and explicitly
references A as historical context. Both belong to the same logical order.

The frozen browser `Order` schema requires a complete store `PrepareOutput` and
has no unprepared variant (`contracts/browser-api.yaml`, Order; required snapshot
and version aliases). Consequently the browser reload returns the edited cart
and `checkout_available=false / checkout_reason=reprepare_required`. Idle
historical order cards are hidden; direct GET of an idle edited order returns
409/reprepare_required. A financial card with an attempt/paid result retains A's
original version and snapshot IDs and has no current consent. It is never
relabeled as B. `paid_snapshot` remains A after late settlement. A separate
unprepared B order card/current-version alias would require a browser/shared
persistence contract extension; this module does not fabricate a `PrepareOutput`
to satisfy that shape. Server consumers use `pendingVersion` for B.

At created/pending/unknown/succeeded A, reprepare and cancellation conflict before
any store tool. B confirmation/payment also fail before tool reads. Edits do not
regress awaiting_payment or paid status, change attempt A/key/Money, touch its
reserve, or bypass its barrier. A late verified success still atomically records
paid_version=A and outbox(A) while the edited cart/pending B survives. Even a
verified canceled/failed A cannot make B payable: actual prepare and new consent
are still required. The SQL insert trigger also rejects checkout through shared
persistence while a matching draft exists or the cart revision/decision is stale.

`consentAction` binds an exact reply to one explicitly shown current card. “Buy”
only prepares; ambiguity clarifies. The guarded service remains authoritative.
Product policy covers both ui-agent fixtures without fixed product/quantity/
fulfillment/budget defaults. Confirmed total includes fulfillment; a line sum
cannot invent a breakdown. Unknown ingredients, budget excess, inactive
integration, reserve expiry and price/composition drift deny checkout.

Verification uses PostgreSQL 17 with substituted external store tools, asserting
persisted rows, payloads, transitions and forbidden effects. The main regression
uses production service edit of 2→3 soups and delivery→pickup under unknown A:
B has no snapshot/reserve/proof; verify/confirm/begin/reprepare/cancel perform no
HTTP; A's attempt/key/Money/status/reserve survive; late success pays A. Other
checks cover awaiting_payment preservation, real prepare/new consent after the
barrier resolves, reload, SQL checkout, owner/stale edits, drift and concurrent
edit/decline/intent/settlement fencing. Tests were changed after implementation
for the human's clarified unprepared-B contract. No live checkout or rendered
browser evidence is claimed.

Final attempt-5 evidence on executable source `522bfad`:

- `sh scripts/checks/run.sh validate` passed: workspace typechecks/builds and
  contract schema compilation.
- `sh scripts/checks/run.sh component` passed: 32 files / 777 tests, with no
  skipped tests. The Orders component file contributed 50 PostgreSQL tests.
- Focused server typecheck and Orders tests passed (2 files / 74 tests) before
  the last key/old-button assertions; the final full component run covers those
  assertions too. The isolated main-scenario rerun also passed.

An intermediate full run exposed an incorrect new test expectation: reusing A's
key with B's version correctly produces `idempotency_conflict`, not
`state_conflict`. The assertion now requires that exact contract error while
retaining no-tool-call and unchanged-attempt checks. An earlier fixture assertion
selected the other guest's cart by row position; it now selects by cart ID. Only
this evidence documentation changed after the final checks.
