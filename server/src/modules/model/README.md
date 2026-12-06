# Model execution boundary

`createModelModule` installs `app.model: ModelService` on the root Fastify instance.
It reuses the security runtime and limiter; registration has no model HTTP dependency.
Generation/dialogue owners call `app.model.execute(identity, input, request, signal?)`.
`identity` must come from `app.security.operator/guest/machine(request)`, never from JSON.
This module adds no browser route. `cancel(identity, runId)` is owner-bound across replicas.

Messages contain only projected synthetic context/normalized results. Do not pass requests,
headers, raw HTTP responses, session objects or store authorization. A final transport boundary
projects message fields, strips sensitive structured keys, known environment credentials,
credential patterns and cookie/auth lines. Credentials are only in the HTTP bearer header.
Structured mode uses DeepSeek-compatible `response_format: {type: 'json_object'}` with a JSON
instruction and a mandatory consumer validator. Tools use function definitions and validated
JSON arguments; unknown tools, truncated output and malformed responses fail before dispatch.
Provider diagnostics are discarded; there are no model retries or credential-bearing redirects.
Consumers remain responsible for authoritative DSL/domain validation and server policy.

Configuration uses the chart's existing environment names: `MODEL_URL` (base, versioned base,
or full `/chat/completions` URL), `MODEL_NAME` (default `deepseek-chat`), and `MODEL_API_KEY_ENV`
(default `MODEL_API_KEY`, an environment **name** populated by a Kubernetes Secret key ref).
A missing endpoint/key or both tariff rates zero returns `model_unconfigured` on execution.
No code reads Kubernetes Secrets or supplies demo credentials. HTTP is allowed for explicitly
configured synthetic/internal endpoints; production deployment must configure HTTPS.

Limits: `INPUT_MAX_CHARACTERS=8000`, `CONTEXT_MAX_TOKENS=32000`, `TURN_MAX_STEPS=12`,
`TURN_MAX_SECONDS=60`, `SESSION_MAX_TOKENS=100000`, `SESSION_MAX_USD=1`,
`RATE_REQUESTS_PER_MINUTE=30`, `RATE_BURST=10`. Each model call and each tool dispatch consumes
one step. A conservative UTF-8 byte estimate plus framing and requested output must fit context;
it intentionally rejects some prompts that a provider tokenizer could fit. `MODEL_MAX_OUTPUT_TOKENS`
(default 2048) and `MODEL_MAX_RESPONSE_BYTES` (1048576) bound response work. Input checks count
Unicode code points and apply to the current input and every user message.

Tariff: `TARIFF_INPUT_USD_PER_MILLION` and `TARIFF_OUTPUT_USD_PER_MILLION` are nonnegative,
fixed decimal strings (up to six fractional digits), with at least one positive rate. USD limits
allow twelve fractional digits. Arithmetic uses integer picodollars (10^12 per USD).

PostgreSQL owns module tables `model_budget_accounts`, `model_runs`, `model_budget_reservations`.
Registration installs additive DDL transactionally under the shared migration advisory lock:
this task cannot edit shared migrations. Both operator and guest sessions have real FK bindings;
machine calls share the original guest's account. Every mutation rechecks live credentials and
scope. Lock ordering is session, account, run, reservation. No external I/O occurs in a SQL scope.
The scaffold `agent_usage` table is not the accounting authority for this module; it has no
reservations/operator sessions/sub-cent precision. No consumer should write competing usage totals.

Before HTTP, commit a conservative full input/output reservation against session token and cost
limits. In-flight reservations compete across replicas. Valid reported usage settles once using
the rates captured at reservation; missing usage, rejected output, crash or uncertain network
retains the full debit. Overreported usage is charged and stops execution, even if it exceeds the
budget. Reservations never expire into free capacity. Restarted processes see the same debit,
run deadline and cancellation reason. The execution result always reports `completed` or
`stopped` with a stable reason. A failed tool ends the run without another model completion.

Tools receive `{signal, beforeEffect}`. Persist/validate the durable intent first; await
`beforeEffect()` immediately before **each** new external effect, and enforce the tool owner's
revision/fencing/order guard. Already-started effects may outlive abort, so their durable intents
remain the owning backend's recovery obligation. Budget cancellation neither deletes nor marks
those intents successful/failed. A run deadline bounds waiting even for non-cooperative I/O;
DB checks reject new effects after remote cancellation/deadline. Financial workers never call
this limiter or depend on model budget. Host tool implementations are trusted code and must use
the supplied effect guard; this boundary is not a sandbox for arbitrary JavaScript callbacks.
