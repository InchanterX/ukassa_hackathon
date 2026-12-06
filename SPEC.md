# ukassa — спецификация первого выпуска

## Basis

Проект `ukassa`, режим `new_project`, исходный checkout
`5680a85cca3c2026cd0f38d11dbd29f90782e0a8`. Авторитетны
[requirements.yaml](requirements.yaml), [brief](brief/01_product.md),
[scope](brief/02_scope.md), [PLAN.md](PLAN.md) и [DECISIONS.md](DECISIONS.md).
Все R01–R36 обязательны; четыре sealed answers revision 5 от
`2026-12-03T07:13:52.741585Z` сохраняются без нового интервью.

Этот результат адресно согласует существующие спецификацию, контракты и DAG.
Приложение, deployment, Live-проверки и тесты ещё не реализованы.
Исторические стадии S1–S5 описывают предметную последовательность решения.
Для текущего исполнительского контракта `tasks.yaml` использует **S4 scaffold**
и **S5 implementation**: ранняя проверка MCP, безопасность, интеграция,
покупка и проверка упаковки являются S5-задачами. Отдельных planning/release
стадий и S6 нет. Последующий явный интеграционный блок пишет и запускает
`tests/e2e`; ни одна задача этого DAG не владеет этим каталогом.

## Product

Самостоятельное Helm-приложение: светлый адаптивный виджет магазина, backend,
операторский интерфейс, PostgreSQL и Redis. UI/API работают под одним публичным
HTTPS origin. Backend публикует нормализованный MCP магазина и вызывает
отдельный платёжный MCP ЮKassa. Один chart и app digest подключают разные
OpenAPI A/B без пересборки. Один магазин на установку, store ID присутствует
в данных, кеше и авторизации.

Ассистент извлекает состав, количества, бюджет и поддерживаемое получение из
текущего запроса покупателя, проверяет по данным магазина и уточняет только
обязательные недостающие условия. Пицца/два кваса/pickup/1200 RUB — приёмочный
fixture, не постоянная policy. Второй fixture: «Два овощных супа без сельдерея
и три морса, доставка, до 1800 ₽». Он требует проверки состава, 2 супа/3 морса,
delivery и подтверждённого итога с доставкой ≤180000 копеек RUB, без подстановки
товаров/получения первого примера. Меняются все четыре параметра (R12).

Исходный приёмочный запрос: «Собери заказ на двоих до 1 200 ₽. Нужна пицца без грибов и
по квасу каждому. Самовывоз.» Агент получает актуальный состав из магазина,
выбирает проверенную пиццу и ровно два кваса, передаёт pickup, уточняет только
обязательное. Магазин подтверждает позиции, итог ≤120000 копеек RUB и резерв.
Нельзя определять состав по названию или знаниям модели. Если состав неизвестен,
подходящей корзины нет, бюджет превышен, интеграция не активна или резерв
не действует, backend исключает оплату и сообщает конкретную причину.

«Купи» запускает подготовку. Карточка строится из сохранённой версии;
отдельная кнопка «Подтвердить» или однозначный ответ о текущей карточке сохраняет
согласие владельца с этой версией. Неоднозначный ответ требует уточнения.
«Не подтверждать» не создаёт платёж. Любое изменение отменяет старое согласие.
После повторной проверки магазина backend сохраняет попытку до сети и получает
проверенную ссылку «Оплатить в ЮKassa» настоящим MCP create_payment.

Достоверный финансовый успех, paid_version исходной попытки и outbox фиксируются атомарно. До подтверждения
магазина: «Оплата получена, оформление заказа завершается». Worker доставляет
тот же event_id; processed/already_processed подтверждает доставку. Только
явный fulfilled+committed оплаченной версии даёт paid_confirmed и завершает
существующий резерв без второго списания остатков. cannot_fulfill с reason и
released/expired даёт delivered/requires_review, сохраняя succeeded/paid_version;
outage/lost ack требует retry. Reload восстанавливает историю/корзину/статусы.
Потерянный ответ означает unknown, блокирует новый платёж и отмену до сверки;
UI: «Проверяем результат операции. Статус обновится после подтверждения».
Поздняя неисполняемая оплата сохраняется с requires_review, доступным сотруднику.
Внешние полные/частичные возвраты обнаруживаются, сверяются и доставляются
магазину; агент не создаёт возврат.

## Architecture

TypeScript, Node.js 24 LTS, Fastify, React/Vite; npm workspaces `server`, `web`,
`dev/fixtures`, один корневой package-lock.json. Точные совместимые patch versions
и upstream image refs закрепляются в scaffold/implementation. Финальные
app/fixtures registry digests выдаёт штатный build-блок; до него используются
явные локальные source-revision refs, без фиктивных digest. Одна non-root
production image обслуживает UI/API/MCP на 8080;
worker работает в каждой replica этого модульного монолита. PostgreSQL 17 —
источник истины; Redis 7.4 — допускающий потерю кеш и distributed limiter.

| Граница / будущие файлы | Владелец и эффект |
| --- | --- |
| `server/src/app.ts`, `config.ts`, `contracts/**`, `platform/**` | Scaffold связывает плагины, конфигурацию, контракты, логгер; persistence владеет SQL, health — только локальными зависимостями. |
| `modules/sessions`, `platform/security` | Principal, cookie, origin, ownership, MCP credentials, retention, безопасный доступ к истории. |
| `modules/operator` | Отдельный локальный login по Argon2id hash из Secret; отдельная cookie. |
| `modules/model` | Настраиваемый OpenAI-совместимый HTTP клиент deepseek-chat, structured output/tool calling; секрет остаётся на сервере. |
| `modules/plan`, `modules/executor`, `modules/integration` | DSL validation, разрешённый HTTP, кандидаты/активация/health capabilities. Авторизация магазина подставляется сервером. |
| `modules/store`, `modules/mcp` | Пять нормализованных owner-bound инструментов поверх активного плана, временные результаты по ID. |
| `modules/agent`, `modules/orders` | Ограниченный ход модели, проверенные выбранные снимки, корзина/версии/согласие/резерв. |
| `modules/payment-provider`, `modules/payments`, `modules/refunds` | Проверенный внешний MCP, попытки, доверенный финансовый результат, внешние возвраты. |
| `modules/outbox`, `modules/reconciliation` | Durable PostgreSQL jobs/leases, повторы/доставка, unknown/status/refund сверка независимо от гостевой сессии. |
| `web/src/widget`, `web/src/operator` | UI потребляет серверный контракт; не определяет деньги, права или финансовые переходы. |
| `dev/fixtures/src/**` | Синтетические роли A/B/model/payment, детерминированные часы и сбои. Не Live-доказательство. |

T01 generates contract types and registers typed module ports; features replace
unavailable stubs inside owned directories. Ordered migrations/co-located tests
discover automatically. Shared manifests/dependencies are scaffold-owned;
T01→T02→T22→T23 serializes check/packaging ownership (task ACs).

## Contracts

Нормативный индекс — [contracts/README.md](contracts/README.md): browser HTTP,
store MCP/tools, integration DSL/mapping, state/transactions, payment adapter,
UI/agent и deployment. Wire schemas — OpenAPI 3.1 и JSON Schema 2020-12.
Контракты определяют inputs/outputs/errors/права/side effects/совместимость;
потребители используют сгенерированные типы. `docs/contracts/payment-observed.md`
будет только фактическим mapping неизвестного MCP, не второй нормативной копией.

## Security

Backend определяет owner/store/права, деньги и переходы; модель/frontend этого
не делают. Нормативные wire-поля — browser-api.yaml, политики — state.md,
integration.md и store-mcp.md. Обязательные отказы:

- Гостевая и отдельная operator Secure/HttpOnly/SameSite=Lax host cookie;
  operator Argon2id hash из Secret, rate-limited login, без SSO (Q2).
  Cookie не даёт machine MCP/provider callback права.
- Все cookie-мутации, включая session/login/credential issuance, требуют точного
  PUBLIC_ORIGIN; foreign/missing Origin и forged forwarded headers не обходят его.
  Проверяется владелец dialogue/result/cart/order/attempt/refund.
- Одноразовая выдача required token/expires_at/scope: response token не writeOnly,
  request OperatorLogin.password writeOnly. В БД только hash, без token в логах
  или повторного чтения; standard HTTP MCP initialize/list/call ограничены
  owner/store и отклоняются после expiry/revoke credential либо сессии (R09).
- OpenAPI/docs/model/store responses недоверенны. DSL не исполняет код;
  validator до сети проверяет schema/types/routes/fields/refs/mutations/limits.
  Allowlist охватывает sources/$ref/DNS/IP/redirects; metadata запрещены,
  internal address требует явного разрешения. Auth инжектирует сервер.
  Внешние тексты/URL/media не исполняются как HTML/код.

## Financial invariants

[state.md](contracts/state.md) — авторитетный контракт SQL/переходов/locks,
[store-tools.schema.json](contracts/store-tools.schema.json) — события и typed ack,
[payment-mcp.md](contracts/payment-mcp.md) — provider trust/recovery.

Money — точные BIGINT minor units + currency, в JSON десятичные целые строки;
external IDs неизменны. Unknown/mixed currency, precision/overflow дают отказ.
Все immutable versions принадлежат logical_order_id; local_order_id — его wire
alias. current_version_id и nullable paid_version_id раздельны. Partial unique
index payment_attempts(logical_order_id) для created/pending/unknown/succeeded
запрещает второй платёж через любую версию/replica; refund не снимает барьер.
Новая попытка только после доказанного canceled/failed_to_create с revalidation;
новая самостоятельная покупка требует явного намерения/согласия, без ID bypass.

Edit/reprepare/confirm/begin/settlement берут lock logical order, затем attempt/
children. B/consent не меняют attempt A/key/Money/paid version. Reprepare резерва A
при барьере отклонён до HTTP. Durable intent/revision/fencing защищают mutation
и поздний ответ; begin отклоняется до завершения затрагивающего version/reserve intent.
Network I/O вне SQL. Begin: внешний get_order → под lock повтор owner/current
consent/version/fingerprint/Money/store version/reserve/barrier/intent проверок →
commit attempt/key/correlation/исходной версии → MCP. Timeout/crash — unknown;
неполная выборка не доказывает failed_to_create, равная сумма — корреляцию;
reconcile не создаёт платёж, скрытые retries только по доказанному safe contract.

Settlement под тем же guard сверяет provider ID/correlation/Money/status и
атомарно пишет succeeded + paid_version=A + paid_pending_business + outbox(A),
сохраняя current=B. Redirect/frontend/model не подтверждают деньги; подлинность
callback устанавливается фактическим контрактом, при необходимости server read.
Worker с lease fencing повторяет immutable event_id/payload оплаченной версии.
Processed/already_processed — доставка, не исполнение. Таблица outcome в
state.md обязательна: fulfilled+committed → delivered/paid_confirmed без нового
stock effect; cannot_fulfill+released|expired+reason → terminal delivered/
requires_review с succeeded/paid version; outage/lost ack → retry; malformed ack
не подтверждает исполнение. RefundAck не commit покупки. Ack/state атомарны.

Refund/cancel/late-success transitions and retention follow state.md; no session,
Redis or dialogue loss can erase finances/jobs. Refund creation stays outside agent.
Обязательный сценарий T04/T12/T16/T17/T19/T21: A send/lost reply → edit/confirm B →
begin B denied → late success A; current=B/paid=A, snapshot/reserve/outbox A,
one provider effect. Отдельно reserve-A reprepare denied до HTTP и гонки
edit/reprepare/confirm/begin/settlement/tabs/replicas/restart проверяются по DB/
payload/effect counters, не одному UI.

## Configuration

Q3: deepseek-chat через конфигурируемый OpenAI-совместимый HTTP endpoint;
Live structured output и tool calling проверяются и для генерации, и для диалога.
Только synthetic demo data, без секретов/cookie в модели.
Серверные configurable defaults: 8000 input characters, 32000 context tokens,
12 шагов/60 секунд на ход, 100000 tokens и расчётный 1 USD на сессию по
настроенному тарифу, 30 requests/minute с burst 10. PostgreSQL учитывает
session budget между replicas; Redis limiter fail-closed для новых ограничиваемых
действий. Фоновая финансовая сверка не зависит от limiter.

Q4: session 86400 секунд, dialogue 30 дней, reservation request 7200 секунд —
независимые настройки. Фактический expires_at подтверждает магазин; payment
expiry — отдельное проверенное свойство провайдера и не продлевает резерв.
Financial retention default 0; в первом выпуске автоматическая очистка финансовых
записей и незавершённых jobs выключена независимо от очистки диалога.

Helm values/schema разрешают только openapi_autogenerate/same_origin.
Неподдерживаемые режимы дают диагностируемый отказ lint/template/install.
Все workload resources, storage, ports/probes, internal/external DB/Redis,
Secret refs и модель/магазин/MCP/лимиты документируются в values.

## Packaging

T01 provides workspace/check bootstrap; T02 scaffolds every artifact in
[deployment.md#Artifact responsibilities](contracts/deployment.md#artifact-responsibilities).
T22 implements independent packaging; T23 repeats clean final-source builds/runs,
inventory/Helm/kustomize/schema/drift/secret-ref checks. Both Dockerfiles,
deploy/images.yaml, chart-generated deploy/base, deploy/overlays/demo and names/
keys-only deploy/secrets.yaml have S4 and S5 ownership. Renderer is shared with
later pipeline build; third Dockerfile is unnecessary (pinned runner image).

App8080/Service80→8080/HTTPS443, internal PG5432/Redis6379; startup/liveness
/health/live and readiness /health/ready test local dependencies only. PG10Gi PVC
is retained; Redis cache is disposable; external DB/Redis omit internal resources.
Same-image migration init waits for DB under advisory lock, without pre-install
DB hook. Probe thresholds/resources/Secret keys are normative in deployment.md.

## Delivery boundaries

| Владелец | Результат |
| --- | --- |
| S4/S5 T01–T24 | Код, локальные builds/component/SQL/protocol/packaging checks, Dockerfiles/chart/compose/base/demo/inventories и поздние сценарии. App/fixtures local source-revision refs; release digest pending build. |
| Integration-блок | После реализации пишет/запускает tests/e2e, сохраняет настоящий exit code/artifacts. S6 нет. |
| Pipeline build | Финальные build/push/настоящие OCI registry manifest digests; тем же renderer согласует inventory/base/demo. Docker config ID не release digest. |
| Deploy | Развёртывает build outputs; Conductor владеет scheduling/publication/acceptance. |
| Поздняя acceptance | Обязательные Live model/A-B/product MCP/refunds, Helm install/upgrade/PVC/probes/public HTTPS и Loki при наличии. До наблюдения not_verified. |
| Оператор | Доступы, registry access, cluster/storage/bootstrap/DNS/TLS/реальные Secret; ручная OCI публикация не требуется. |

S4/S5 code completion не требует published image, rollout или public HTTPS.
Исключение Q1/R04: достаточный **реальный** operator probe bundle/runner обязателен
до checkout T16. T03 блокирует T16/T17/T18/T21/T23; independent sessions/store/
orders/UI/outbox/fixtures/T22 и подготовка отчёта T24 продолжаются.
Production adapters и offline checks T07/T09/T13/T16/T18 отделены от обязательных
поздних Live наблюдений; это не отменяет раннюю T03 и не делает stubs Live.

T1 covers critical/complex security/money/concurrency work; T2 normal
implementation; no T3 slice is needed. Only selected architecture-patterns@2/
codebase-design@1 remain. Estimates are preliminary; no execution states transfer.

## Verification

`tasks.yaml`: version1/project_id ukassa, только S4 scaffold/S5 implementation;
каждая задача имеет observable ACs, positive estimate, SPEC section и contract refs.
Параллельные owned globs не пересекаются; dependencies локальны текущему DAG.

Непустой defaults.e2e (CheckCommand):

```sh
docker compose -p ukassa-check --profile check run --build --rm e2e
```

Host check_env управляет только Docker/Compose/POSIX scripts; Node/DB/browser/
validate/component/packaging работают в pinned контейнерах. T01 bootstrap → T02 →
T22/T23. [deployment.md](contracts/deployment.md) задаёт состав Compose, доверенный
local CA/TLS, health/completion, seed/reset/time/faults, isolated volumes и cleanup.
CheckCommand fields belong to defaults, not individual tasks. T22/T23 ACs require
`sh scripts/checks/run.sh packaging`; it is not global before T22 implements it.
Missing tests/e2e/empty suite/lockfile — nonzero, не пустой pass. E2e пишет/запускает
следующий integration-блок; этот DAG готовит интерфейс и component/SQL/protocol checks.
Для concurrency используется настоящий PostgreSQL; финансовые результаты сверяются
по DB/HTTP/MCP/provider/stock counters. UI checks покрывают optional data/flag off,
согласие, current/paid snapshots и reload. Stdout коррелирует request/order/attempt/
event/integration version без secrets/cookies/dialogues; Loki только при наличии.

### Coverage and evidence ownership

coverage.yaml связывает R01–R36 с task ACs, не runtime pass. T24 по deployment.md
готовит матрицу шести групп: Helm/HTTPS/права; A/B OpenAPI/Live/MCP; диалог/резерв/
согласие/платёж/событие; повторы/unknown/drift/reload; refunds/restart/Redis;
conditional UI/modes/stdout/Loki. Каждое наблюдение содержит command, owner/stage,
environment, source/local ref, plan tuple, redacted artifacts и pass/fail/blocked/
not_verified. Build позже добавляет registry digest. Prepared scenario/local fixture/
отсутствие runtime результата не закрывают Live AC; R04 ранний обязательный blocker.

### Authoring validation

Validate strict task/schema/DAG/ownership/coverage contracts and wire cases;
FK/locks/fencing/provider guarantees require runtime checks. Frozen inputs remain
unchanged. No application/build/e2e/Live/rollout result is claimed here.

## Limits and evidence gaps

Q1/R04 требует реальных tools/list и тестового tools/call create_payment с
correlation/idempotency/retries/lost-response recovery/status/refunds/callback
verification/payment expiry evidence до checkout. Достаточный operator bundle
или authorized runner с test profile/network/scoped secret injection пока
не представлен: T03 blocked, конкретный недостающий артефакт задан payment-mcp.md.
При недостаточном контракте фиксируется необходимое изменение MCP; direct API/
mock/молчание путь не заменяют. Независимые работы продолжаются.

Аудит эксперимента fa0422e3278e9a02dc1fe5ec4b44b4127f707c52 — T06; история не
runtime pass. Package patches/upstream refs фиксируются реализацией; registry
digests — pipeline build. Live модель/планы A/B/product MCP/refunds/public Helm/
HTTPS/PVC/Loki при наличии обязательны на своих этапах, сейчас not_verified.

Исключены SSO, iframe, внешний MCP бизнеса, HTTP без OpenAPI, полный каталог,
SaaS tenant management, refund от агента, реальные деньги в demo, отдельный Loki,
cluster bootstrap/реальные Secret. Optional store data не исключают UI-проверку
их отсутствия. Временные authoring ограничения не требования продукта.

### Alignment handoff

| Пункт | Документное состояние / проверка реализации |
| --- | --- |
| 1. Logical-order guard | Исправлены SPEC/state/payment/browser/store/T04/T12/T16/T17/T19/T21: index по logical order, current/paid IDs, lock order/intents/fencing, A lost reply→B→late A и no-HTTP reserve-A reprepare. |
| 2. Delivery/fulfillment | Исправлены state/store/mapping/worker/fixture ACs: typed BusinessAck, отдельный RefundAck; fulfilled+committed, terminal refusal, outage и malformed ack различаются по DB/stock counters. |
| 3. One-time token | Исправлены browser/store/T05/T10/T21: required readable response token, writeOnly request password, hash-only/no logs; issuance→standard MCP→expiry/revoke. |
| 4. Delivery order/Q1 | Уже исправленные local completion→build/push/digest→deploy→public acceptance и tiers сохранены; T03 ранний blocker, T22/T24 независимы. |
| 5. Residual handoff | coverage/SPEC/task ACs согласованы. Повторы review — один дефект; отсутствующий runtime при планировании не новый scope и не pass. |
| 6. Universal assistant | Product/ui-agent/T12/T13/T19/T21: текущий запрос, два fixtures с разными товарами/количествами/бюджетом/получением; unknown/overbudget denied. |

Закрыты документные расхождения, реализация всех 24 задач впереди. Requirements/
brief/PLAN/solution не изменялись, R01–R36/Q1–Q4/scope сохранены. Их residual списки
о version-only index, writeOnly token, ack/policy описывают состояние до этой
коррекции: владельцам следует отметить закрытие в обычном alignment, без новой
продуктовой задачи. Иных изменений frozen product inputs не требуется.
Открытые внешние evidence перечислены выше; новых approval gates нет.
