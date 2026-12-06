# Store MCP v1

`/mcp` — стандартный HTTP transport официального TypeScript MCP SDK с
initialize/tools/list/tools/call, проверяется штатным клиентом. Ровно пять buyer
tools. Input/output JSON Schemas берутся из `$defs` store-tools.schema.json:
`SearchInput/SearchOutput`, `ProductInput/ProductOutput`, `PrepareInput/PrepareOutput`,
`OrderInput/OrderOutput`, `CancelInput/CancelOutput` соответственно.
structuredContent соответствует output schema, error — стандартный isError
с безопасным доменным envelope из README. Protocol/version negotiation выполняет
SDK. Не изобретать собственный JSON-RPC endpoint вместо MCP.

Machine bearer выдаётся owner-bound browser mutation и хранится только hash;
scope store/principal, срок не дольше guest session. Cookie не заменяет bearer;
origin-less machine request не получает браузерных прав. После истечения owner
session credential недействителен. Все IDs проверяются до HTTP эффекта.
Выдача `/api/session/mcp-tokens` требует guest cookie + точный PUBLIC_ORIGIN и
возвращает обязательные одноразовые token/expires_at/scope (token не writeOnly).
OperatorLogin.password остаётся writeOnly. Token не логируется и повторно не
читается; сервер хранит только hash. Проверка: выдача → стандартный HTTP MCP
initialize/list/call в owner/store scope → отказ после expiry либо отзыва
credential/сессии (включая logout). Подстановка cookie вместо bearer отклоняется.

| Tool | Вход/выход и эффект |
| --- | --- |
| search_products | query/limit/поддержанные filters/cursor → result_id, products, next_cursor. Серверный TTL result ID + owner/store/integration. Product содержит ID/вариант, name/Money/availability/link и доступные media/discount/characteristics. |
| get_product | product_id/variant_id → актуальный product/detail. ingredients=null означает неизвестный состав; [] допустим только при явно подтверждённом пустом составе. Название не доказывает безопасность. |
| prepare_order | local_order_id при повторе, operation_key, items/variant/quantity, fulfillment, requested_ttl_seconds → external ID, immutable snapshot/total/currency, reservation ID/expires_at, local order/version IDs. При первом вызове без local ID сервер выделяет owner-bound ID; ключ всё равно стабилен. |
| get_order | external_order_id → current store status/lines/Money/reservation/store version если есть. Backend разрешает только принадлежащую principal локальную связь, не любой внешний заказ. |
| cancel_order | external_order_id/operation_key/reason → canceled и released по достоверному store ack. Unknown payment блокирует отмену до reconcile, succeeded запрещает unpaid cancel. |

Backend инжектирует store auth и server IDs; модель не назначает owner/store и
не задаёт payment amount. Limits поддержанных фильтров/fulfillment объявляются
валидированным планом, unknown filter отвергается, а не игнорируется молча.
Временный search result не заменяет актуальный get_product или checkout get_order.
Selected snapshot и версии долговременны в PG, полный каталог не импортируется.
Деньги точные по README, любые смешанные/неизвестные валюты блокируют checkout.

local_order_id идентифицирует logical order; PrepareOutput.logical_order_id равен
ему, version_id — immutable order_version_id внутри этого logical order.
Новая самостоятельная покупка требует явного намерения и отдельного согласия;
отсутствие local ID не разрешает серверу обходить финансовый барьер новым ID.
Browser, agent и MCP prepare/cancel используют одну orders policy. Общий guard
edit/reprepare/confirm/begin/settlement, intent/revision/fencing и partial unique
attempt index по logical_order_id заданы state.md. Барьер любой версии A запрещает
create B; mutating reprepare резерва A при барьере получает state_conflict до HTTP.
Нереализованный orders port возвращает unavailable, не обходит guard прямым HTTP.

Store A prepare — один HTTP call. Store B — calculate_estimate POST, затем
allocate_estimate POST с estimate key из первого результата. На **обоих** POST
должна быть подтверждённая привязка исходного operation_key; deterministic
step suffix допустим только по валидированному mapping без потери исходной связи.
Operation scope включает store/integration/tool; args fingerprint immutable.
Тот же key+args возвращает прежний результат без второго эффекта; другие args —
idempotency_conflict до сети. Результаты промежуточных шагов durable. Потерянный
ответ mutating step требует доказанного store idempotency/recovery, не blind replay.

## Worker-only business events

Delivery endpoint выбирает валидированный internal plan, не buyer tool.
Payload BusinessEvent: event_id, type `payment.succeeded`/`refund.succeeded`,
logical_order_id (=local_order_id), order_version_id оплаченного снимка,
external_order_id, payment_id, refund_id для refund, Money, occurred_at при наличии.
Payload/event_id неизменны на retry. Settlement A при current=B сохраняет paid=A;
event/external order/reservation относятся к A, не к произвольно current B.

Payment response нормализуется в BusinessAck: event_id, result=processed|
already_processed, fulfillment_outcome=fulfilled|cannot_fulfill, reservation_status,
reason обязательно при отказе. Свободный order_status только диагностический.
Валидатор схемы и подтверждённого mapping отвергает неполные/противоречивые
сочетания и чужой event/version/reservation до финансового state transition.

[state.md#Delivery and fulfillment](state.md#delivery-and-fulfillment) is the
single outcome table: fulfilled+committed confirms; cannot_fulfill+released|expired+
reason terminates delivered/requires_review preserving succeeded/paid version;
outage/lost ack retries; malformed/foreign ack never proves fulfillment.
Processed/already_processed alone is not fulfilled. Mapping must prove typed
outcomes or suspend dependent capability. Ack/state apply atomically with lease
fencing and stable event/payload. RefundAck {event_id,result} only confirms refund
delivery; store owns partial-refund stock decisions.

Price history — проверенная необязательная backend capability, не шестой buyer
tool: product ID → [{date, price: Money}], единая валюта/валидные даты.
UI скрывает график без capability или features.priceHistory.enabled.
Сравнение допускает только одинаковые characteristic name/unit/type из API.

Observable: стандартный MCP-клиент видит пять tools и вызывает каждое;
обезличенный HTTP journal A/B доказывает порядок шагов, estimate key, оба operation
bindings, one reserve при повторе, conflict при других args, cancel/event dedup.
Live-generated activated планы отдельно от fixture plans, chart/app digest одинаковы.
На A/B проверяются все typed outcomes, duplicate already_processed, outage/lost
ack и malformed ack по DB/HTTP/stock counters, не одному тексту UI.
