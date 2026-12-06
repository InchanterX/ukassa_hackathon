# Bounded shopping dialogue

`POST /api/chat/runs` uses the session security runtime (exact Origin, live owner,
Redis limiter), and persists the current user message before model execution.
Agent/model/store/orders decorators are resolved at request time. No HTTP runs in
agent SQL transactions. `operation_key` binds conversation and text; retries never
rerun effects, even after a crash. A concurrent turn is rejected while a claim is
live; expired claims lose effect authority and return `time_limit`. Existing v1
unavailable results keep their original response on retry.

The configured `ModelService` owns PostgreSQL session token/cost reservations,
context limits, model steps and timeouts. One `resolve_request` call is allowed;
the host additionally counts each catalogue/order-tool call and checks the model
checkpoint, durable agent claim, session and abort signal before new work. Nested
store mutations retain executor intent/fencing/recovery and orders financial
barriers. A timeout does not erase already-started intents. Server messages report
limits/errors, never model-invented success. Stored history is projected as text
and normalized product views and passes the model's credential-redacting boundary.
No request, headers, cookies, credentials, or payment authority enter model tools.

The model proposes search queries and literal current-request quantity evidence.
Before inspecting a proposal, the server extracts an independent source ledger:
product clauses, explicit ingredient exclusions and uncertain list boundaries.
Proposal validation then requires every clause and its full positive constraints;
the model cannot erase a clause by omitting it or quoting only its noun. The server
parses RUB caps with exact integer arithmetic and explicit pickup/delivery.
Its quantity ledger keeps headcount, units per person and total scope separate.
«На троих по два супа каждому» requires six soups; «на троих всего два супа»
requires two. Each coordinated «по» item is multiplied independently. The entire
source clause supplies this evidence even if the model quotes only the noun.
An unmarked singular noun in a per-person list also needs scope clarification;
an explicit singular declaration such as «нужна пицца» retains one total item.
Missing/conflicting headcount, unclear per-person units or scope requires a
targeted clarification before any catalogue/cart/prepare work. Short headcount
answers (e.g. «троих») and scope answers («всего 2»/«по 2») complete the persisted
active request without replacing its products, composition, cap or fulfillment.
It refuses missing/ambiguous conditions rather than inheriting
historical defaults. A short answer may complete only the immediately persisted
missing fulfillment, quantity, RUB budget or excluded-composition condition,
including after reload. Quantity questions retain the particular unresolved clause;
the other requested products and conditions remain intact. A fresh complete request
replaces pending context. An uncounted continuation such as «без сельдерея и хлеб»
retains bread as an ambiguous clause, asks whether it is a product and how many,
and performs no catalogue/cart/prepare work. «Три хлеба» resolves that clause as a
product; «без хлеба» explicitly resolves it as an exclusion. Supported genitive
ingredient lists (e.g. «без грибов и сельдерея») retain both exclusions. Unsupported
list grammar requires clarification. Every product clause, including uncounted products, must
be represented before preparing. Required product terms come from the full request
clause even if the model quotes only its noun. Current detail name/typed string
characteristics must confirm product qualifiers; explicit positive ingredients and
exclusions require the ingredient array. Descriptions cannot prove attributes or
composition. Exclusion matching uses an explicit supported ingredient vocabulary,
including Russian noun/adjective forms and English aliases (e.g. «лука»/«лук»/
«луковый»/«onions»). Opaque excluded terms or store composition components refuse
as composition_unknown; substring absence is not evidence that they are safe.
Ingredient restrictions retain their source scope: «два супа без лука и три морса»
restricts only soup; «во всём заказе исключить лук» restricts every item. An
unattached «без лука» after multiple items needs «во всём заказе» or «только»
with one unambiguous source item before prepare. The pending source ledger stores
server-generated item IDs, retained through short clarification and reload. The
model does not supply those IDs or decide scope. Cart selections and versioned
Orders policies carry the IDs and local/global exclusions through persistence,
prepare and consent revalidation using the shared Orders composition checker.
Opaque ingredients block only items which must prove an ingredient's absence.
Distinct request positions selecting the same product/variant need clarification;
they are never automatically merged. The [attempt 12 diagnosis](verification/attempt12/README.md)
is historical evidence of the original defect; registered regressions now cover it.
Candidate exploration and basket size are bounded. The cheapest
verified candidate for each requested item is tried; if no basket fits, the user
can change the request. This is not an exhaustive catalogue/knapsack optimizer.
Final store total (including delivery) and reserve are validated by orders.

Product cards are persisted `message.product_view` snapshots projected exclusively
from normalized search/detail schemas. Reload uses sessions' existing projection;
it neither parses model JSON/HTML nor reruns a store effect. Internal `card`
references bind short confirmations to the immediately preceding shown version.
Orders rechecks current owner/version/cart, ingredients, store snapshot and reserve.
Buy only prepares. Ambiguous text, stale cards and decline never grant consent.
An unresolved or refused shopping request fences Buy against an older cart. This
internal persisted refusal survives reload and short controls, including a failed
model response; only a resolved clarification or new shopping request replaces it.
The refusal metadata is neither a browser card nor model authority.

This checkout has no payments creation service, and payment-provider explicitly
reports unverified evidence. Chat saves consent through orders and reports payment
creation unavailable. It never bypasses that boundary by calling provider directly,
creates no financial attempt, and never claims payment success. Integrating a real
payment creation port remains with the payment owner.

## Local regression verification

Run the repository checks from its root:

```sh
sh scripts/checks/run.sh validate
sh scripts/checks/run.sh component
```

For focused verification in a prepared Node.js 24 workspace with dependencies and
generated contracts, use `npx vitest run server/src/modules/agent`. The dialogue
suite exercises the production chat route, model service, store persistence and
OrdersService against isolated real PostgreSQL schemas. Model HTTP, catalogue
tools and the Redis limiter are controlled substitutes; this suite does not prove
real model, store HTTP or Redis compatibility. The wider component suites cover
those separate boundaries.

Dialogue assertions cover both request fixtures, ambiguous product/exclusion scope,
short persisted answers, forbidden onion forms, unknown composition, vegetable
qualifiers versus cheaper meat soup, and refusal fences against an older basket.
Per-person regressions assert six soups, two total soups, six soups/three drinks,
numeric and inflected headcounts, and refusal of wrong model totals before any
store call. Ambiguous people/units/scope tests assert no prepare/payment, a
persisted clarification, the completed order after reload/short answer, and replay
without effects; the other item and positive composition remain in the request.
They inspect saved lines, policy, consent and effect counters: ambiguity or failed
constraints must leave prepare/payment effects absent, and reload/retry must not
repeat effects. Buy and later current-card consent remain separate order actions.

The focused suite needs PostgreSQL 17 (a disposable configured test database or
the existing local bootstrap). The full component suite also needs Redis binaries;
its Alpine bootstrap installs missing packages. A failed package installation is
setup failure, not a behavioral test result. Preserve that failure in check
evidence; do not skip assertions or modify unrelated bootstrap code to obtain a
pass. Concurrent Docker checks must not run `npm ci` against the same dependency
volume because one run can remove another run's test dependencies.

The [attempt 7 merged-main reproduction](verification/attempt7/README.md) retains
complete lossless stdout/stderr archives, actual exit codes, source/runner
identities and separate failure/unhandled-error summaries. The exact component
check passed all 921 tests on task/main combined source; validate also passed.
The earlier pre-merge failure was not reproduced, and no implementation or test
timeout change is claimed as its repair.

## Prepared Live dialogue scenario — not_verified

Use the deployed configured `MODEL_URL`, `MODEL_NAME` (baseline `deepseek-chat`),
Secret-ref model key and positive configured tariff. Use synthetic store data only.
This scenario needs a real model runner and an activated store A/B plan bundle;
neither fixture HTTP nor scripted completions establish Live compatibility.

1. Start a guest session on PUBLIC_ORIGIN; submit the pizza/kvass request from
   contracts/ui-agent.md with a fresh operation key. Record sanitized model profile,
   source revision, active plan tuple, response run reason and normalized tool IDs.
   Verify current get_product ingredients, quantities 1/2, pickup and confirmed
   total <=120000 RUB minor; no consent/attempt before a separate confirmation.
2. In the SAME dialogue submit the soup/mors request. Verify current ingredients
   exclude celery, quantities 2/3, delivery and confirmed total including delivery
   <=180000 RUB minor, with no inherited pizza/kvass/pickup/budget. Reload and verify
   stored product_view and order snapshots without new catalogue/prepare calls.
   Also submit «На троих по два супа и по одному напитку каждому, самовывоз»:
   verify six soups/three drinks, versus two soups for «На троих всего два супа».
   Remove or make headcount/units/scope ambiguous and verify clarification without
   prepare; answer briefly after reload and verify preservation of all conditions.
3. Send Buy, then ambiguous text/decline/stale-card confirmation; inspect persisted
   decisions and attempts, not model prose. Only a separate unambiguous current-card
   confirmation may persist consent. Payment remains blocked until provider evidence
   and the payment service are integrated. Never record a fixture payment as Live.
4. Exercise unknown ingredients, unavailable basket, confirmed overbudget delivery,
   hostile product descriptions, failed tools and low input/context/step/time/token/
   cost/rate limits. Capture stable reasons and absence of NEW effects after stop.
5. Save sanitized real dialogue structured-output/tool-call traces and durable
   outcomes per A/B configuration. Record pass/fail only for actually executed
   observations. With no authorized runner/bundle/credentials, retain not_verified.
