# State v1

## Persistence and ownership

PostgreSQL 17 — единственный источник истины. Нужны записи:

| Таблицы/группа | Обязательные связи и поля |
| --- | --- |
| guest_sessions, operator_sessions, mcp_credentials | hashed opaque credential, principal, store_id, issued_at/expires_at/revoked_at; operator role отдельно; machine scope не шире гостевого владельца. |
| conversations, messages, carts, selected_snapshots, tool_results | owner principal/store, dialogue TTL, result TTL, immutable selected detail, optimistic cart revision. Не полный каталог. |
| integration_versions, integration_capabilities | source URL/checksum/API version, canonical plan/digest, candidate/active/rejected, validated_at, capability status/reason/dependencies. |
| logical_orders, order_versions, consents, reservations | logical_order_id, separate current_version_id/nullable paid_version_id, revision; immutable version→logical order FK, local/external IDs, integration reference, lines/prices/total/fulfillment, store version, reservation ID/expires_at, owner consent timestamp/version. |
| operation_intents, operation_steps | logical order/version/reservation, intent ID/revision/fencing, mutation scope/status; store/integration/tool/operation key, canonical args fingerprint, step ID, stable derived binding, persisted result and effect status. |
| payment_attempts | logical_order_id + immutable order_version_id/owner/store, key/correlation before I/O, provider ID/link, expected money, status, verified evidence reference, next_reconcile_at. |
| refunds | unique provider refund ID in provider/store scope, payment/order links, money, status, provider timestamp if present. |
| outbox | stable event_id, logical_order_id/order_version_id оплаченного снимка, immutable payload/hash, delivery status, attempts/last error/next_at, lease_token/lease_until, typed ack/outcome/reason. |
| reconciliation_jobs, agent_usage | durable attempt/refund jobs; session token/cost counters and run deadlines shared between replicas. |

FK не каскадируют удаление финансов/заданий из session/conversation. Истёкший
principal может оставаться технической связью без действующего credential.
Каждая public repository query принимает серверный owner/store context;
внутренние worker queries используют узкий service context. Чужой ID не раскрывает
запись. Operator получает review view по отдельному праву, без гостевого обхода.
`local_order_id` — существующее wire-имя серверного `logical_order_id`, не ID
версии. Alias-поля равны; сервер проверяет это вместе с owner/store. Logical order
хранит current_version_id и отдельный nullable paid_version_id; обе ссылки и
attempt/intent/reservation принадлежат тому же logical order (composite FK).
Старые версии, consent и integration reference неизменны. Статусы отдельно от
снимка. Согласие относится к current; редактирование не стирает факт оплаты A.

Redis: TTL catalogue keys включают store/integration version; персональные —
principal. Rate limit атомарен и fail-closed при Redis outage. Session cost/token
budget долговременен в PG. Cache loss не меняет attempts/keys/consents/outbox.
Financial workers продолжаются независимо от Redis limiter.

## State machines

| Сущность | Разрешённые переходы и guard |
| --- | --- |
| order | prepare → awaiting_confirmation; current consent → awaiting_payment только пока нет verified success; verified success → paid_pending_business с paid_version_id из attempt; fulfilled+committed оплаченной версии → paid_confirmed; доказанно unpaid cancel + store ack → canceled; cannot_fulfill+released/expired+reason → requires_review с сохранением succeeded/paid_version. Edit/confirm B не регрессируют финансовый статус A. |
| attempt | insert → created; достоверно создан → pending; неопределённый send/crash/timeout → unknown; verified provider result → succeeded/canceled; доказанно не создан → failed_to_create. created/pending/unknown могут сразу получить verified terminal result. unknown → pending только при достоверно найденном действующем платеже; succeeded необратим, refund отдельный. |
| reservation | store-confirmed active → committed только при fulfilled+committed существующего резерва оплаченной версии; active → released при доказанно unpaid store cancel ack либо cannot_fulfill+released+reason; active → expired по фактическому expires_at/сверке. Late success не стирается expired; поздний commit только по явному store fulfillment, иначе сверка/явный отказ. |
| refund | обнаружение → pending/succeeded/canceled; pending → succeeded/canceled только достоверно; succeeded не становится canceled из-за устаревшего callback. |
| delivery | insert pending → processing (claim lease) → delivered (ack) или needs_retry (ошибка/lease expiry); needs_retry → processing по next_at. delivered терминален. |

Неперечисленный/регрессивный переход даёт state_conflict либо идемпотентный
no-op уже подтверждённого результата. Отмена магазина не может отменить
verified succeeded. Проверенный поздний success после локальной отмены/expiry
всегда сохраняется и сверяется с магазином, при невозможности requires_review.
Отказ исполнения признаётся только явным бизнес-ответом; timeout не даёт review
вместо повторной доставки. Refund не меняет order в unpaid.

## Transactions and concurrency

- Money: BIGINT minor + currency, positive item quantity, checked arithmetic,
  суммы строк точны, подтверждённый total включает выбранное получение; валюта
  едина. Без явной store-разбивки charges нельзя выводить total только из
  товарных строк или приписывать магазину неуказанные налоги/сборы.
- Partial unique index на payment_attempts(logical_order_id) WHERE status IN
  (created,pending,unknown,succeeded). succeeded сохраняет запрет повторного
  списания навсегда. Unique provider payment ID, unique provider refund ID,
  unique event_id, unique operation key scope + immutable args fingerprint.
- edit/reprepare/confirm/begin/settlement используют один guard и порядок locks:
  logical order, затем attempt/дочерние записи. Edit/confirm B не удаляют attempt A,
  не меняют её сумму/key и не снимают барьер. Самостоятельная новая покупка требует
  нового logical order ID и отдельного согласия; сервер не выдаёт ID для обхода.
  Retry только после доказанного canceled/failed_to_create и полной revalidation;
  succeeded сохраняет барьер также после refund. Redis не обеспечивает uniqueness.
- prepare сохраняет operation intent под logical-order lock до изменяющих HTTP steps. Каждый step и
  результат durable, исходный key связан с каждым POST. Повтор с изменёнными
  args — conflict до сети; эффект не повторяется без доказанного safe replay.
  Reprepare, меняющий/освобождающий резерв A при created/pending/unknown/succeeded,
  получает state_conflict до изменяющего HTTP. Begin не проходит до завершения
  mutating intent, затрагивающего проверяемую версию/резерв. Поздний ответ
  применяется только к своему intent/version после проверки revision/fencing.
- begin payment: get_order вне SQL transaction; затем короткий lock logical order,
  owner/current consent/version membership/fingerprint/Money/reserve deadline/
  barrier/pending intent recheck; insert attempt/logical_order_id/order_version_id/key/
  correlation; commit; MCP I/O. Перед send проверяется оставшийся reserve срок.
  Не держать SQL lock через network. Не обещать распределённую атомарность;
  любые поздние расхождения обрабатывает reconciliation.
- Crash после commit до/после send оставляет recoverable intent; worker сначала
  ищет исход по verified correlation. created без ответа не превращается в
  failed_to_create; второй create запрещён вне доказанного идемпотентного MCP.
- apply verified payment: lock logical order, затем attempt, проверка ID/correlation/money/status;
  в одной transaction succeeded + paid_version_id=attempt.order_version_id +
  paid_pending_business + outbox/payment job исходной версии. current=B не меняется
  при settlement A; событие/резерв относятся к A, B не получает paid.
  Rollback не оставляет успех без event; duplicate callback — no-op.
- apply refund: lock исходный payment, unique refund ID, проверить currency/links,
  sum succeeded ≤ captured amount. success + stable refund outbox атомарны.
  pending/canceled не увеличивают successful sum, дубли не увеличивают её снова.
- claim jobs: SELECT FOR UPDATE SKIP LOCKED, fencing token/lease_until; network
  после commit. Ack/retry возможен только текущим lease token. Просроченный
  processing восстанавливается. Bounded exponential backoff+jitter, delay cap
  configurable; нет TTL удаления незавершённых jobs и конечного отказа без записи.
- Ack и переходы заказа/резерва записываются атомарно под актуальным lease fencing,
  используя оплаченный снимок, не current. Проверяются event ID и связь
  event/version/reservation с immutable payload. RefundAck завершает только refund
  delivery, не подтверждает исполнение покупки.

## Delivery and fulfillment

Payment `BusinessAck` и refund `RefundAck` определены в store-tools.schema.json.
Processed/already_processed подтверждает обработку события, не исполнение.
Свободный order_status не заменяет typed outcome. Минимальный payment mapping
подтверждает event_id/result, fulfillment_outcome/reservation_status и reason
при отказе; неподдерживаемый mapping приостанавливает зависимое действие.

| Проверенный ответ по оплаченной версии | Доставка | Оплата / заказ / резерв |
| --- | --- | --- |
| fulfilled + committed | delivered | succeeded / paid_confirmed / committed существующего резерва, без второго stock decrement. |
| cannot_fulfill + released либо expired + reason | delivered, терминально | succeeded / requires_review, paid_version сохранена; дальнейшее решение сотрудника. |
| Outage, timeout, lost ack либо решение ещё не получено | needs_retry / сверка | succeeded / paid_pending_business, прежние event_id/payload; нет фиктивного отказа. |
| Неполный/противоречивый outcome либо чужой event/version | Ошибка контракта, сверка/разбор | Не переводить в paid_confirmed/committed, не стирать успех. |

Terminal cannot_fulfill не повторяется бесконечно. Временное отсутствие решения
не синтезирует fulfillment_outcome. Refund delivery не коммитит резерв оплаты.

## Retention and recovery

Default session 86400 seconds, dialogue 30 days, requested reserve 7200 seconds
независимы. Фактический резерв подтверждён API, payment expiry устанавливается
MCP probe отдельно. Financial retention default 0; автоматическое удаление
финансов и незавершённых jobs в первом выпуске отключено. Cleanup dialogue
не затрагивает finances/outbox. Истёкшая cookie или новый гость не открывает
старые записи. Active cookie reload получает историю/корзину/серверные статусы.

Component checks используют реальный PG и конкурирующие connections/replicas:
двойной confirm/begin, crash до/после I/O, unique constraints, refund races,
atomic rollback, expired lease/fenced ack, store timeout после эффекта. Restart
PG на том же PVC и Redis flush должны сохранить financial counts/IDs, историю
и единственное применение business effects. Unknown остаётся unknown без
достоверных доказательств, отсутствие в неполной выборке не является отказом.

Обязательный сценарий: A send/lost reply → edit/confirm B → begin B denied →
late success A. Сохраняются current=B, paid=A, снимок/резерв/outbox A и один
provider payment. Отдельно reprepare, затрагивающий резерв A, отклоняется до HTTP.
Гонки edit/reprepare/confirm/begin/settlement, tabs/replicas/restart/параллельная
сверка проверяются по DB rows, payload, provider и stock counters. На A/B
проверяются все строки таблицы outcome, включая already_processed без эффекта.
