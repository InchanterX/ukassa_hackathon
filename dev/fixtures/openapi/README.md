# Synthetic internal fixture profiles v1

All content is invented for offline tests. This is neither a discovered YooKassa MCP schema nor evidence of Live model/store/payment compatibility. The official SDK carries our explicitly synthetic payment tools over stateless Streamable HTTP at `/mcp`. The model exposes a deterministic, nonstreaming OpenAI-compatible subset. No real credentials, payment endpoint or customer data are used. These controls belong on an isolated disposable test network, with no production authorization promise.

One existing fixture image selects `ROLE=store-a|store-b|model|payment-mcp`, `PORT=8080`, and `FIXTURE_SEED_PATH`. Source entrypoint is `dev/fixtures/src/index.ts`; compiled entrypoint is `dev/fixtures/dist/index.js`. T22/T23 own image packaging and independent repetition. No Dockerfile, Compose or shared manifests are changed by this task.

## State and observations

Each role is a single writer. `FIXTURE_STATE_PATH` defaults to `/tmp/ukassa-fixture-${ROLE}.json`. Every effect, original request fingerprint, saved response, inventory, estimate, notification, event and journal record is committed together by atomic rename with file and directory fsync before replying. Same-path process restart, including SIGKILL after the commit, preserves them. Mount this path on a writable disposable volume for container replacement. Different role instances/tests need separate files; two processes sharing one file are unsupported. Client tabs/replicas can concurrently call the same fixture owner. This file persistence does not prove PostgreSQL locking, host isolation or production durability.

`GET /health` identifies the role and `synthetic-internal` implementation. `GET /__fixtures/state` exposes controlled time, immutable IDs, complete requests/results, barriers and counters. Journals contain sequence/time/action/path/key, logical/version/event/reservation/estimate IDs, and a counter snapshot. These are synthetic data only. `received`, `replay`, `conflict`, `rejected`, `effect`, barrier arrival and lost reply are distinct. A denied consumer operation must produce no new `received` request; fixture rejection after HTTP is not the consumer's required pre-network guard.

Counters have distinct meanings: `reserve` counts inventory holds; `release` counts their release/expiry once; `stock`/`fulfillment` count committed reserves once; `stock_units` sums committed quantities; `delivery` counts unique acknowledged event IDs, including refund events; `provider` counts provider creations, `refund` counts unique external refunds, and `refunded_minor` sums exact RUB refund amounts. `inventory[product_id]` contains available/reserved/committed units. Reserving removes available units; fulfillment transfers reserved to committed with no second available deduction. Refund delivery never invents stock restoration. Reset is explicitly destructive to disposable fixture state.

## Control APIs (all roles)

| Method/path | Body / result |
| --- | --- |
| GET `/__fixtures/seed` | Complete active synthetic seed, scenarios, UI variants and product detail decorations. |
| POST `/__fixtures/seed` or `/__fixtures/reset` | `{}` resets; optional `scenario_id` selects pizza-pickup or soup-delivery and its feature defaults. Returns state. Invalid scenario fails without reset. |
| POST `/__fixtures/time` | `{ "now": "2026-01-01T14:00:00Z" }`; absolute controlled time. Active reserves expire at `now >= expires_at`, releasing inventory once. |
| POST `/__fixtures/features` | `{ "priceHistory": { "enabled": false } }`; data remains present while history endpoint becomes unavailable. Consumer UI must also honor its feature flag. |
| POST `/__fixtures/faults` | Object of booleans from table below. Replaces all faults; `{}` clears them. Unknown names/types are 400. |
| POST `/__fixtures/barriers` | `{ "id":"late-A", "path":"/payments", "phase":"after_effect", "key":"original-key", "hide_until_release":true }`. Key optional; phase before_effect or after_effect. One matching barrier is used per phase (arm nonoverlapping matches). |
| POST `/__fixtures/barriers/{id}/release` | `{}`; releases all matching arrived requests and future requests; returns barrier with stored input/results. |

Controls need no idempotency header. Business mutations require a nonempty `Idempotency-Key`. Scope is role+path; same key and JSON body (object key order independent) returns saved result without another effect; changed body is 409. Errors/outage before effect do not consume the key. After-effect reply loss preserves the key and result. Reset fences in-flight requests so they cannot apply old effects into the new generation.

Barrier `status` is `armed|waiting|released`; poll `arrivals`, without sleeps, to establish ordering. Before-effect blocks before idempotency recheck/effect; after-effect blocks after durable commit. `hide_until_release` on an after-effect payment barrier hides status/callback discovery until explicit release; the payment list reports `complete:false`. A missing/held result is unresolved. After client abort or fixture restart the result stays in `barriers[id].requests[].result`; release makes status discovery visible without a new provider creation. Releasing is explicit even after restart. See `data/race-scenarios.json` for consumer timelines, including lost A/edit-confirm B/begin denied/late A, reserve-A reprepare denial and tab/replica races. These scripts specify consumer assertions; this fixture does not implement application consent/attempt locks.

## Store A and B

`store-a.json` and `store-b.json` are OpenAPI 3.1 with complete request/result schemas and operation IDs, served as `/openapi.json`; `/docs` serves this document. Prices are decimal integer minor-unit strings, currency RUB. Both profiles expose product detail and optional history, order recheck, cancel, business events. A uses `products/product_id/name/ingredients/price`; B catalog uses `items/sku/title/composition/amount`, with a normalized detail response. Both UI-agent requests are in `data/scenarios.json`; totals are independently specified as 110000 pickup and 150000 delivery, including the 20000 delivery fee. Ingredients are authoritative; names deliberately contain misleading cases.

A: `POST /prepare` (`prepareOrder`) takes logical_order_id, immutable version_id, operation_key, items, fulfillment and requested_ttl_seconds. It calculates and reserves in one call, returning a nonempty estimate_key and original operation_key with lines/total/fee/reserve/expiry/store version. No preliminary HTTP estimate is required for A.

B: `POST /calculate` (`calculate_estimate`) takes the same fields, calculates exact lines/total/delivery_fee and returns estimate_key with original operation_key. `POST /allocate` (`allocate_estimate`) takes that estimate_key, logical_order_id, version_id and operation_key; **both** POSTs use the identical original Idempotency-Key and body operation_key. Foreign/absent estimate or context/key mismatch fails. Calculate has no reserve/stock effect. Allocate preserves the exact estimate; it does not recalculate under a new key. A and B reject fresh-key duplicate reservations of the same immutable version. A real reprepare must use a new version after consumer guards allow it.

`POST /cancel`: external_order_id, operation_key, reason. Repeated cancel releases inventory once; committed or expired reserve cannot be canceled. `GET /orders/{id}` returns current reserve/lines/total/store_version/checked_at. These fixture responses are mapped to normalized tools by `data/store-{a,b}.plan.json`, with source checksum. Plans are static synthetic examples for offline tests; they are not Live-generated/activated plans. Regenerate with `node dev/fixtures/openapi/generate.mjs` in the pinned check container.

`POST /events` takes the normative BusinessEvent fields: event_id, type, local_order_id (=logical_order_id), logical_order_id, order_version_id, external_order_id, payment_id, amount, optional occurred_at, and refund_id for refunds. Original event ID+payload is immutable; changed payload conflicts even with a new transport key. Wrong version/logical order/Money is rejected. Refund IDs also deduplicate independently. Consumer mapping validates BusinessAck for payments and separate RefundAck for refunds.

| Condition | Payment acknowledgement / effect |
| --- | --- |
| Active reserve | processed + fulfilled + committed; one stock effect. |
| Already same event | already_processed + saved outcome/reserve/reason; no new delivery/stock. Same transport key returns the exact saved reply. |
| cannot_fulfill fault | processed + cannot_fulfill + released + synthetic_unavailable reason; delivery only, release once. |
| Clock or reserve_expired fault | processed + cannot_fulfill + expired + reserve_expired reason; delivery only. |
| outage | 503; no delivery/stock effect. |
| lost_ack | Connection closes after committed event+ack; retry safely recovers/deduplicates. |
| contradictory_ack | Intentionally invalid fulfilled+released response after normal durable effect. The success schema and consumer validator must reject it; clearing fault restores truthful saved ack. |
| refund.succeeded | RefundAck `{event_id,result}` only; no fulfillment fields/stock effect. |

## Faults

| Name | Deterministic behavior |
| --- | --- |
| price_before_consent | Adds 10000 minor units to each unit during a fresh prepare/calculate, forcing a changed card/budget check. |
| price_after_consent | Order recheck exposes +10000 total/delivery fee and changed store_version; original prepared snapshot remains immutable. |
| reserve_expired | Immediately expires active reserves; clock advancement independently tests actual TTL. |
| outage | Business reads/writes fail 503; health/controls/state remain available. |
| lost_reply | All business mutation replies close after durable effect; no synthetic financial failure. Calculate is a durable idempotent intermediate result, with no reserve. |
| lost_ack / contradictory_ack / cannot_fulfill | Store event behaviors from table above. |
| missed_callback | Provider effects remain discoverable but no notification is queued. |
| forged_callback | Queues a notification with invalid internal test marker. Verification rejects it. |
| payment_pending | Newly created synthetic payments are pending; POST /payments/settle transitions specified payment_id to succeeded. |
| partial_refund / full_refund | External refund creation uses half remaining / all remaining amount; mutually exclusive. Refund IDs remain deduplicated and total cannot exceed payment. |

## Synthetic payment MCP and internal control HTTP

The three tools in `payment-tools.json` are named **synthetic_create_payment**, **synthetic_get_payment**, **synthetic_list_refunds** to avoid asserting real MCP tool names/fields. Initialize/list/call use the official SDK. Create requires operation_key, attempt_id, logical_order_id, order_version_id, correlation and exact positive amount; returns stable id, status, HTTPS `.invalid` payment_url, controlled creation/expiry and synthetic profile. Get reads by payment_id or correlation; unresolved is never definitely absent. Refund scan returns complete snapshots. No buyer refund tool exists. `reservation_id` is an optional internal correlation annotation, never a provider guarantee.

Internal HTTP equivalents: POST `/payments` uses the Idempotency-Key header (same effect/key store as MCP); GET `/payments?correlation=...`, GET `/payments/{id}`, GET `/refunds?payment_id=...`. `POST /refunds` creates external test refunds with payment_id, refund_id and amount; repeated ID+args replays, changed amount conflicts and aggregate cap is enforced. Full and partial refund faults support controlled amounts. `POST /payments/settle` is a test control, not a buyer tool.

GET `/callbacks` lists synthetic notifications. POST `/callbacks/verify` (Idempotency-Key required) rejects forged markers/correlation/Money and returns the authoritative stored snapshot for valid internal markers. `synthetic:<id>` is explicitly an internal test marker, publicly documented, **not** a signature, credential, or real webhook authentication scheme. It tests a consumer's rejection/reconciliation path only. Real provider callback authenticity and status semantics remain unknown under Q1.

## Synthetic model

POST `/v1/chat/completions` (also `/chat/completions`) accepts model/messages, optional tools and response_format; stream=true is unsupported. Exact two seed requests produce distinct JSON intents with items/quantities/budget/fulfillment/excluded ingredients. If get_product is offered, the first answer is a tool_call; after a tool result the next is structured intent. No model answer grants consent or establishes financial success.

For deterministic plan generation/dialogue variants, POST `/__fixtures/model` with `{ "messages": [{ "role":"assistant", "content":"...JSON plan..." }] }`. Responses are served once in sequence with durable cursor. The model does not invent a plan from arbitrary sources; load the supplied static fixture plan explicitly. Token counts are synthetic zero, not performance or cost evidence. Optional media URLs are synthetic `.invalid` placeholders for metadata presence, not working remote image assets.

## Verification boundaries

`src/runtime.test.ts` builds the feature runtime and exercises public HTTP + official MCP client, JSON Schema results and static plans, independent totals, replay/conflicts, per-item inventory, restart, typed outcomes, callback/refund paths, model intents and deterministic barriers. These tests were added after implementation. Existing `dev/checks/fixture-runtime.test.ts` tests the older fallback and alone cannot establish feature behavior. Consumer SQL/consent guards, browser rendering, actual model/payment MCP and Live A/B generation require their respective owners' tests/evidence.
