# Контракты ukassa v1

Основание: [SPEC](../SPEC.md#Basis), R01–R36, Q1–Q4 revision 5.
Это проект интерфейсов, не свидетельство runtime-проверок.

| Контракт | Потребители и авторитет |
| --- | --- |
| browser-api.yaml (OpenAPI 3.1) | Browser/operator → backend. Описывает права, поля и ошибки. |
| store-tools.schema.json (JSON Schema 2020-12), store-mcp.md | Agent/стандартный MCP-клиент → backend → HTTP API магазина. |
| integration-plan.schema.json, integration.md | Model generator/operator → validator → bounded executor. |
| state.md | Все backend-модули, SQL миграции, финансовые переходы и фоновые jobs. |
| payment-mcp.md | Backend → внешний MCP ЮKassa; внешняя схема устанавливается только фактическим probe. |
| ui-agent.md | Диалог, UI данные/состояния и лимиты. |
| deployment.md | S4/S5 упаковка, inventories, check runner и доказательства. |

Совместимость v1: optional поля могут добавляться после общего изменения
контракта; удаление/переименование/изменение смысла обязательного поля — новая
версия. Unknown денежные валюты/enum/поля плана не принимаются молча.
Внешние ID — непрозрачные строки, без trim/case conversion/числовой конверсии.
Money JSON: `{minor: "120000", currency: "RUB"}`; minor — неотрицательная
десятичная целая строка, SQL BIGINT; входная цена decimal точно разбирается
по известному currency exponent без floating point. Некорректная точность,
переполнение или неизвестная валюта дают отказ. Timestamp — UTC RFC3339.

Browser errors: `{error: {code, message, request_id, retryable, details?}}`.
HTTP 400 invalid_request, 401 unauthenticated/session_expired, 403 forbidden/
origin_denied, 404 not_found (включая недоступную чужую сущность, без утечки),
409 stale_version/idempotency_conflict/confirmation_required/reservation_invalid/
state_conflict, 422 invalid_plan/unsupported_capability/currency_mismatch,
429 limit_exceeded, 502 upstream_invalid, 503 dependency_unavailable/
integration_suspended/payment_contract_unverified, 504 operation_unknown.
Сообщения безопасны; details не содержат upstream credentials/диалогов.
MCP protocol errors используют стандартный JSON-RPC/MCP SDK; доменные ошибки
возвращаются как tool result isError с теми же code/retryable/request_id.
Unknown не означает разрешённый повтор create.

`local_order_id`/browser `order_id` — существующие имена logical_order_id;
server-enforced aliases равны. Immutable order_version_id принадлежит этому
logical order. Browser Order.version_id означает current_version_id, Attempt.version_id
— исходный order_version_id, ReviewCase.version_id — paid_version_id. Current и
paid snapshots раздельны. Межверсионный guard/unique constraint и lock order —
state.md; output schemas не заменяют эти семантические проверки.
BusinessAck — typed payment delivery/fulfillment; RefundAck — только refund
delivery. EventOperation в integration-plan задаёт обе output mappings, выбранные
backend по сохранённому event.type. Условия outcome едины со state.md.

Все endpoints имеют серверную schema validation и ограничение тела. Owner IDs,
store ID и auth никогда не приходят от модели как источник прав. Один store на
install не отменяет изоляции. Нормативные contracts не принадлежат S5 consumers;
потребители генерируют/импортируют типы из scaffold. Неизвестный внешний MCP
фиксируется в обезличенном evidence, не заполняется предположениями о direct API.


Delivery/evidence ownership is defined in [SPEC](../SPEC.md#delivery-boundaries).
Q1 real MCP evidence precedes checkout; missing evidence never passes, while
independent implementation and T24 continue. No scope reduction.
