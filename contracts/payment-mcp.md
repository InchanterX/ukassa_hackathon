# Payment MCP boundary v1

## Evidence prerequisite (Q1, R04)

Внешняя tools schema, transport, metadata/idempotency headers, webhook signature,
status/refund tools и payment expiry **неизвестны**. Контракт прямого API ЮKassa
не переносится в MCP по аналогии. До реализации checkout T03 обязан:

1. Получить tools/list настоящего MCP и сделать tools/call create_payment
   тестового магазина с разрешённым профилем. Сохранить обезличенные schema,
   input/result/profile/time/transport/SDK versions, реальные tool names и trace.
2. Доказать стабильную корреляцию local attempt к provider payment и recovery
   после потерянного ответа, including transport/SDK/proxy retries и их границы.
3. Проверить idempotent create с тем же key; adapter отклоняет тот же key с
   другими args до сети, поведение провайдера отдельно документируется. Определить
   безопасный способ найти уже созданный результат без нового финансового эффекта.
4. Установить authenticated status и refund discovery, пропущенные notifications,
   callback authenticity и payment expiry. Нельзя считать подпись существующей
   или доверять отсутствию платежа в неполной выдаче.
5. Зафиксировать actual schema mapping в docs/contracts/payment-observed.md и
   redacted evidence в docs/evidence/payment/**. Документировать доказанные и
   отсутствующие гарантии, без credentials/cookies/полных диалогов.

Если доступа/гарантий нет: blocker с необходимым изменением MCP и наблюдаемым
основанием; T03 не принимается как успешная prerequisite, T16/T17/T18
и зависящие T21/T23 остаются заблокированы. T24 готовит отчёт/поздние сценарии
независимо, сохраняя блокирующий R04 и открытые финансовые AC. Независимые
задачи продолжаются. Нет прямого API/mock
fallback, нового approval gate или разрешения сменить путь из-за молчания.
Fixture MCP реализует только явно синтетический внутренний профиль и никогда
не подаётся как фактическое внешнее доказательство.

## Operator-provided evidence/access

T03 создаёт probe/ingestion-интерфейс и описание обязательного evidence без
обращения к реальным ключам в authoring-среде. Для реальной prerequisite
оператор предоставляет один из двух явных механизмов, без нового approval gate:

1. Запускает `scripts/payment-probe/**` с настоящим MCP тестового магазина в
   разрешённой ему среде и передаёт redacted bundle штатным Orchestra
   attachment/artifact. Bundle manifest содержит SHA-256 файлов, время,
   source revision/probe/SDK/transport versions, несекретные endpoint/profile,
   tools/list schema и реальные tools/call inputs/results/трассы всех свойств
   выше. Происхождение — операторский запуск, а не fixture/generated report;
   checksum доказывает целостность, сам по себе не доказывает live-вызов.
2. Даёт авторизованный runner с сетевым доступом, явно указанным разрешённым
   тестовым профилем и scoped runtime credentials через защищённый file mount/
   secret injection. Доступность runner/пути фиксируется, значения не попадают
   в Git, shell arguments или отчёт. Runner запускает probe и выдаёт тот же bundle.

T03 проверяет происхождение/полноту и mapping каждого обязательного свойства.
Маскирование сохраняет устойчивые связи local attempt/key/provider IDs, точные
суммы/валюты/статусы и наблюдение recovery без второго эффекта. Полных платёжных
ссылок с чувствительными параметрами, credentials/cookies/диалогов в evidence нет.
Описание гарантий или скриншот одного платежа не заменяют наблюдения каждого AC.
Нельзя предполагать доступ Musician к Kubernetes Secret приложения.

Нет bundle/runner/access — указать конкретный отсутствующий доступ/артефакт,
R04 остаётся blocker, checkout не начинается. Недостаточные гарантии — указать
необходимое изменение MCP и наблюдаемое основание. Истечение времени не
закрывает prerequisite. Sessions/integration/orders/UI/outbox/fixtures/упаковка
и подготовка T24 продолжаются, direct API/mock не заменяют реальный MCP.

## Internal adapter interface

Это внутренний интерфейс TypeScript, не выдуманная внешняя tools schema:

| Метод | Вход | Результат |
| --- | --- | --- |
| capabilities() | server config + observed contract evidence | verified/unverified и ссылки на probe; correlation/idempotency/recovery/status/refunds/authenticity/expiry guarantees. Checkout requires all mandatory guarantees. |
| create(attempt) | persisted attempt/logical_order_id/immutable order_version_id, Money, server return URL, stable key/correlation | created {providerPaymentId, validatedPaymentUrl, correlation, status, expiresAt?} либо definiteNotCreated с доказательством либо unknown. Передаваемые MCP поля — только фактически подтверждённый mapping. |
| reconcile(attempt) | persisted key/correlation/provider ID при наличии | verified payment snapshot либо unresolved; отсутствие в неполной выборке — unresolved. Не создаёт новый платёж. |
| refunds(payment, cursor?) | verified provider payment ID и сохранённый cursor | verified refund snapshots/cursor/completeness. Pagination/completeness доказаны контрактом; пропущенное уведомление восполняется scan/job. |
| verifyNotification(request) | raw callback в ограниченном размере, server config | verified snapshot либо wakeup for authenticated reconcile либо rejected; никаких изменений денег по непроверенному payload. |

Snapshot: provider payment/refund ID без изменения, local correlation,
Money, status, provider time/expiry если поддерживается, verification method и
redacted evidence reference. Unknown/неподдержанное поле не выдумывается.
URL оплаты: HTTPS, разрешённые подтверждённые provider hosts, без userinfo,
опасных schemes и открытого redirect; не использовать URL от модели.
Return URL принадлежит PUBLIC_ORIGIN, переход по нему не подтверждает деньги.
Ни один buyer tool не принимает amount/provider credentials или создаёт refund.

## Use and trust

[state.md](state.md#transactions-and-concurrency) defines the shared logical-order
guard, insert-before-I/O, immutable attempt/version, unknown recovery and atomic
verified settlement/paid_version/outbox. Same-version replay reuses state/link;
A barrier prevents B create across replicas, including after refund; opening the
link never creates again. Edit/reprepare/confirm/begin/settlement follow that guard,
with no network inside SQL and no reserve-A mutation at a barrier.

Callback authentication follows only the observed contract. Verify immutable
attempt provider ID/correlation/Money/status before settlement; mismatches produce
protected review incidents. Browser/redirect/model/user never establish money.
Unknown cannot become failed_to_create without proof; disabled retries alone
cannot replace reliable recovery. External refunds deduplicate under payment
lock/cap and emit events; no buyer refund creation. Late success survives expiry,
with staff review on inability to fulfill. Typed store outcomes follow state.md.

## Observable validation

Probe и component checks показывают exact match Money/correlation, unknown при
потере ответа после эффекта, отсутствие второго provider create, rejected fake
callback, recovery без browser, внешние partial/full refunds и missed notification.
Concurrent DB tests проверяют refund sum cap, duplicate IDs, success/outbox rollback.
Проверяется A send/lost reply → edit/confirm B → begin B denied → late success A:
current=B, paid=A, event/reserve A, один provider effect. Отдельно reprepare
резерва A отклоняется до HTTP; гонки tabs/replicas/restart не обходят guard.
T16/T17/T18 code completion follows closed Q1 and verified-mapping offline
PG/protocol checks. Consent-gated actual R24 payment and external refunds remain
mandatory later observations via operator runner/evidence. Early probe/fixtures
never replace them; absent later access leaves not_verified (SPEC Delivery boundaries).
