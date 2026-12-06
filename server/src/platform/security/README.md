# Shared security runtime

`modules/sessions` and `modules/operator` install the same root Fastify runtime,
regardless of registration order. Register these modules on the root instance
before `app.ready()`. Production module discovery does this automatically.

- `app.security.guest(request)`, `.operator(request)`, `.machine(request)` require
  the specific authenticated credential kind. `request.securityIdentity` is set
  only by the global hook after a PostgreSQL check on every request.
- `app.security.owner(request)` returns the persistence `OwnerContext` for guest
  or machine callers. Never construct it from model/tool inputs. Financial
  workers keep their existing separate service context and bypass these hooks.
- `app.security.repository.assertOwned(identity, kind, id)` checks live session,
  live machine credential (when applicable), store and owner. Supported kinds:
  conversation/result/cart/order/attempt/refund/external-order. Results and
  dialogue also require their independent TTL. Public known ID references in
  params/body/MCP arguments are checked globally; tool implementations must also
  use this method before effects for IDs obtained indirectly or under other names.
- `/mcp` and descendants require the separate bearer on **every** HTTP request,
  including initialize, list, call and established transport sessions. Cookies,
  transport session IDs and supplied principal/store IDs grant no machine access.
  This module supplies the guard; the MCP module owns protocol transport/tools.
- Every browser mutation under `/api/` requires the exact configured
  `PUBLIC_ORIGIN`; only `/api/provider/notifications` is excluded because its
  adapter independently authenticates provider callbacks. No forwarded header
  participates in origin, identity or client-IP limit decisions.
- `scopedKey(namespace, storeId, integrationId, principalId, suffix)` is the shared
  cache-key builder. Include the active integration version, never a global
  catalogue/personal result key. Credentials must never be key suffixes.

Configuration uses Secret-backed `OPERATOR_PASSWORD_HASH` (Argon2id only),
`SESSION_TTL_SECONDS` (86400), `DIALOGUE_RETENTION_SECONDS` (2592000), optional
`OPERATOR_SESSION_TTL_SECONDS` (86400), `RATE_REQUESTS_PER_MINUTE` (30),
`RATE_BURST` (10), `OPERATOR_LOGIN_REQUESTS_PER_MINUTE`/`OPERATOR_LOGIN_BURST`
(5/5). Login has per-store and per-socket-IP Redis buckets. Missing, malformed or stalled Redis (2s deadline) fails
closed for new bounded actions, while state reads/logout and financial workers
continue. Missing operator hash disables login with a safe 503.

Store identity is `STORE_ID` when set, otherwise a SHA-256 identity of `STORE_URL`,
otherwise `default`. Keep the configured identity stable across replicas and
restarts; changing it intentionally isolates all previous records.

The state projection preserves current and paid snapshots separately and never
returns SQL session/credential rows. Checkout remains unavailable until the
payment owner sets `app.security.checkoutReadiness = async () => ({ available,
reason })` during root module registration. Sessions requires every mandatory
store capability (including event delivery) and calls this provider outside SQL
transactions; missing/failed readiness stays closed. If the payment module loads
before sessions/operator, it can call `installSecurity(app, config)` first. Store
capabilities alone cannot establish payment readiness. Dialogue cleanup runs
once per minute on each replica and deletes only expired conversations/results.
Financial retention is always disabled: no finances, jobs, principals or session
links are deletion targets, including when a retention environment value is set.

`createSessionsModule(options)`/`createOperatorModule(options)` allow real DB and
Redis injection at test seams. Both must share configuration on the same app;
resources injected by the caller remain caller-owned.
