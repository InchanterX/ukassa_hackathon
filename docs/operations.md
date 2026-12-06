# Operations scaffold

The pipeline build owns final builds, publication, registry digests and release
manifest rendering; deployment owns cluster installation. Nothing here publishes
or deploys. `deploy/images.yaml` distinguishes production/check upstream images
from app/fixtures build contexts, Dockerfiles and local source-revision refs.
Upstream version+OCI index digests were obtained from Docker Hub/MCR.
Local refs identify runtime source commit `88bcb99`; release digests
remain `pending-build`, never Docker config IDs. T22/T23 repeat verification
against final source, and pipeline build supplies actual release digests.

## Docker-only checks

Use Docker Engine, Compose v2 and POSIX shell/tar utilities:

```sh
sh scripts/checks/run.sh validate
sh scripts/checks/run.sh component
sh scripts/checks/render.sh
```

The first two stream source into a pinned Node container with a temporary
workspace. The wrapper creates a separate dependency volume for each invocation
and removes it after its one-off container exits.
No host Node or daemon-visible workspace bind mount is required. Tests discover
co-located module tests through the locked Vitest configuration.

`render.sh` runs pinned Helm lint, negative mode checks, all internal/external
DB/Redis combinations, configuration overrides and generated drift checks.
`packaging` dispatch is reserved for T22 and fails explicitly until its
independent packaging suite is supplied.

Compose project/network `ukassa-check` owns disposable volumes. PostgreSQL 17,
Redis 7.4 and fixture roles have no published ports. The check DB uses trust auth
and Redis has no password; these isolated synthetic settings never apply to the
chart. CPU/memory constraints cover every service. App starts after successful
migrations, healthy Redis and seeded fixtures. Caddy exposes only loopback
`8443`, with alias `app.ukassa.test` inside the check network; host access needs
that hostname mapped to loopback. Public origin is exactly
`https://app.ukassa.test:8443`. Copy/trust only Caddy's public root certificate;
the CA private key stays in the Caddy data volume. No TLS bypass is used.

```sh
docker compose -p ukassa-check build app store-a
docker compose -p ukassa-check up -d app proxy
# Future integration owner runs this only after supplying tests and lockfile:
docker compose -p ukassa-check --profile check run --build --rm e2e
```

The e2e service mounts the repository, including future `tests/e2e`, and runs
Playwright 1.57.0 from its digest-pinned image. The script rejects a missing
lockfile, missing/empty suite or a lockfile without matching `@playwright/test`;
it never adds dependencies to that lockfile. It installs locked dependencies,
waits up to 120s for the public CA, trusts it in Node/system/NSS, then waits up
to 120s for verified TLS and `/health/ready` before running the suite. NSS tools
are installed in the disposable runner if absent. Playwright's real nonzero
exit code (including no discovered tests) is preserved. The workspace bind mount
for this future integration interface requires the daemon to see the workspace.
This task does not create or run e2e tests. Current app infrastructure readiness
and UI-serving modules are later-owned prerequisites; full Compose startup is
not claimed as verified.

Remove only disposable check data, explicitly:

```sh
docker compose -p ukassa-check --profile check down --volumes --remove-orphans
```

## Synthetic fixture interface

`dev/fixtures/Dockerfile` is the only fixture image; `ROLE` selects `store-a`,
`store-b`, `model` or `payment-mcp`. It prefers feature-owned
`dev/fixtures/dist/index.js` when present. Until then the owned
`dev/checks/fixture-runtime.mjs` fallback starts all four roles with seed
`ukassa-synthetic-v1` from `FIXTURE_SEED_PATH`. Compose explicitly supplies the
image's `dev/checks/fixtures-seed.json`; another synthetic JSON file may be
mounted read-only at that path. The seed includes verified ingredient lists,
stock, integer-string RUB amounts, pickup and delivery for both acceptance
requests. No credentials or real customer data are included.

Internal-only scaffold endpoints:

| Method/path | Behavior |
| --- | --- |
| GET `/health` | Role, seed ID and explicit `implementation: scaffold` |
| GET `/__fixtures/state` | Seed copy, controlled clock, faults and effects |
| POST `/__fixtures/reset` | Restore initial seed/clock; clear faults/effects |
| POST `/__fixtures/time` | JSON `now` RFC3339 timestamp |
| POST `/__fixtures/faults` | JSON boolean flags, e.g. `outage`; control state only |
| GET `/products` (A), `/catalog` (B) | Distinct catalog wire shapes |

Unknown/business operations return 501. Model completions, payment effects,
reservations, two-step B checkout and operational fault effects remain feature
implementation, never fake successful financial evidence. Later fixture source
must preserve the seed-loading/control interface and take over the four roles;
T22/T23 verify full behavior after that source arrives.

## Kubernetes configuration

The chart is the sole manifest template authority. Base uses chart defaults;
`charts/ukassa/demo-values.yaml` supplies explicit demo host/TLS/origin, local
image input, retained storage, all resources and test MCP profile/endpoint.
`deploy/overlays/demo` is a chart-generated variant with its own kustomization,
namespace `ukassa-demo`; it does not duplicate handwritten workload templates.
The `.test` hosts are placeholders: the deploy owner must provide public DNS,
verified TLS, endpoints and Secret objects before public acceptance.

```sh
sh scripts/render-deploy.sh > deploy/base/resources.yaml
sh scripts/render-deploy.sh '' demo > deploy/overlays/demo/resources.yaml
# Pipeline build substitutes its actual registry image@sha256 reference:
sh scripts/render-deploy.sh "$UKASSA_RELEASE_IMAGE" base > deploy/base/resources.yaml
sh scripts/render-deploy.sh "$UKASSA_RELEASE_IMAGE" demo > deploy/overlays/demo/resources.yaml
```

The renderer writes deterministic YAML to stdout, accepts image refs as arguments
and uses pinned Helm without daemon bind mounts. Re-render both derivatives after
chart changes; do not hand-edit them. T22 adds strict Kubernetes version/schema
and kustomize checks. Operator install/upgrade commands after namespace, Secret,
TLS and backup provisioning are `helm upgrade --install ukassa charts/ukassa
--namespace ukassa-demo --create-namespace -f charts/ukassa/demo-values.yaml
--set-string image="$UKASSA_RELEASE_IMAGE" --wait --timeout 5m`. Run Helm through
the same pinned tooling in Docker if no host Helm is available. Inspect rollout,
health and existing claim identity; never use uninstall/volume deletion as an
upgrade or recovery method. Back up PostgreSQL before an upgrade and verify
restore separately. Retain is not a backup.

All Secret references are configurable names; `deploy/secrets.yaml` contains
only names/keys, never Secret objects or values:

| Setting | App environment / Secret key |
| --- | --- |
| `store.secret` | `STORE_API_TOKEN` / `api-token` |
| `model.secret` | `MODEL_API_KEY` / `api-key` |
| `payment.secret` | `PAYMENT_MCP_TOKEN` / `mcp-token` |
| `operatorSecret` | `OPERATOR_PASSWORD_HASH` / `password-hash` |
| `postgres.secret` | `PGPASSWORD` / `password` |
| `redis.secret` | `REDIS_PASSWORD` / `password` |
| `tlsSecret` | Ingress TLS / `tls.crt`, `tls.key` |

Passwords are assembled into connection URLs by the image's runtime bootstrap
using URL encoding. PostgreSQL database names containing `?`, `#`, CR or LF
are rejected because the pg URL parser cannot preserve them. Internal Redis quotes/escapes its stdin configuration;
password CR/LF is rejected rather than interpreted as config. Passwords never
appear as literal manifest values or Redis CLI arguments. Migrations receive
only PostgreSQL credentials; app receives the six relevant existing Secrets.
Secret rotations require an operator rollout restart. No real credentials belong
in source, inventory, values, image layers, frontend or logs.

`values.yaml` documents defaults; `values.schema.json` rejects unsupported modes,
unknown fields, invalid types, insecure origins and invalid ports. Required
merged defaults remain available when a partial override file is supplied.
Only `store.mode=openapi_autogenerate`, `widget.embedding.mode=same_origin` and
`payment.profile=test` are supported. ConfigMap environment is the interface for
later app modules; rendering a setting alone is not proof a feature consumes it.

| Values | Runtime configuration |
| --- | --- |
| `publicOrigin`, `ports.app` | `PUBLIC_ORIGIN`, `PORT` |
| `store.url/openapiUrl/docsUrl/allowlist/mode` | `STORE_URL`, `STORE_OPENAPI_URL`, `STORE_DOCS_URL`, JSON `STORE_ALLOWLIST`, `STORE_MODE` |
| `widget.embedding.mode` | `WIDGET_EMBEDDING_MODE` |
| `model.url/name`, `payment.url/profile` | `MODEL_URL`, `MODEL_NAME`, `PAYMENT_MCP_URL`, `PAYMENT_PROFILE` |
| `retention.sessionSeconds/dialogueSeconds/reservationSeconds` | `SESSION_TTL_SECONDS`, `DIALOGUE_RETENTION_SECONDS`, `RESERVATION_TTL_SECONDS` |
| `retention.financialSeconds/paymentSeconds` | `FINANCIAL_RETENTION_SECONDS`, `PAYMENT_RETENTION_SECONDS` (0 disables expiry; financial/job deletion stays disabled in first release) |
| `limits.*`, `tariff.*` | Input/context/turn/session bounds, rate/burst and explicit USD tariff; default tariff 0 means unconfigured |
| `features.storeEnabled/paymentsEnabled` | `STORE_ENABLED`, `PAYMENTS_ENABLED` |
| `postgres.*`, `redis.*` | PG host/port/user/database and Redis host/port/password, encoded to `DATABASE_URL`/`REDIS_URL` at startup |

For external DB/Redis set the respective `internal: false`, reachable host,
port and existing Secret name. Internal workload/Service/PVC are then omitted.
Configure external TLS/network policy separately for the selected provider;
the current scaffold connection bootstrap uses PostgreSQL/Redis default client
transport. No DB/Redis ports are publicly exposed by the chart. App defaults:
8080, Service 80→8080, Ingress HTTPS443. `ports`, `probes` and each workload's
`resources` are configurable. PostgreSQL has retained 10Gi ReadWriteOnce storage,
configurable size/StorageClass; Redis is disposable with no persistent volume.

App startup/liveness `/health/live` and readiness `/health/ready` check only
local process/dependencies. PostgreSQL uses pg_isready, Redis authenticated PING.
Probe defaults: startup period 2s/failure 60, readiness 5s/3, liveness 10s/3;
all timeouts 2s. Requests→limits: app and PG 250m/256Mi→1000m/1Gi,
Redis 100m/64Mi→500m/256Mi, migration 100m/128Mi→500m/256Mi. These are initial
estimates, not load measurements. The same-image migration init waits for DB
(up to `migrationWaitSeconds`, default 120), then existing ordered SQL migrations
serialize with PostgreSQL advisory lock; failure blocks the app. No DB hook runs
before internal PG is available. Compose app waits for migration exit 0.

## S5 verification ownership

| Artifacts | T22 packaging | T23 integrated local evidence |
| --- | --- | --- |
| Dockerfile/app image | Clean build, production deps, inventory, layers/client secret scan | UI/API/MCP, migrate, non-root/8080, SIGTERM/drain, leases |
| dev/fixtures/Dockerfile/fixture image | Clean build, all roles, seed/control interface, inventory, secret scan | Deterministic reset/time/fault effects and A/B business behavior |
| Compose/Caddy/check/e2e images and scripts | Config, image inventory, dependency/resource/TLS/CA contracts, missing-suite/lock failures | Clean startup/cleanup, CA trust/health and real runner exit code |
| Chart and generated base/demo | Lint, schema/modes, A/B/all internal/external combinations, kustomize, strict Kubernetes schema, double-render drift, ports/probes/resources/storage/Secret refs | Install/upgrade, same PVC/recovery, dependency readiness, concurrent migrations |
| Inventories, renderer, proxy/check helpers | Every FROM/image/ref accounted for; real immutable upstream digests; names/keys only; eventual release image input | Compare runtime and rendered references after final build |

Only actual runs count as evidence. Integration owns `tests/e2e`, pipeline build
owns final publication/digests, deploy owns rollout, and public/Live evidence is
separate. No cluster install/upgrade, recovery, full app TLS or e2e is claimed here.
