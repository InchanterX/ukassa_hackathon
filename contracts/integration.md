# Integration plan v1

## DSL

integration-plan.schema.json — JSON Schema 2020-12 с additionalProperties=false.
Plan содержит schema_version, API checksum, operations и capabilities; не код.
Каждая operation имеет ограниченный последовательный steps array и нормализующий
output expression. Step адресуется **operationId существующего OpenAPI**, не
произвольным URL. Request mapping делится на path/query/headers/body; сервер
запрещает mapping Authorization/Cookie/Host/Forwarded и подставляет auth сам.
Destination берётся только из явно настроенного server URL, не из плана.

Выражения конечные: input JSON Pointer; результат предшествующего step;
server context (local_order_id/logical_order_id/order_version_id/operation_key/requested_ttl_seconds/store_id);
literal; object fields; map array с item pointer; строго разрешённый transform.
map iterates максимум настроенного output limit. Transform только identity,
decimal_to_minor по явно подтверждённой валюте/scale, enum_map по конечной таблице.
Никаких eval/templates/shell/SQL/JS/новых network operations. JSON Pointer RFC6901,
без внешнего fetch; item допустим только внутри map. Depth/steps/bytes/time
ограничены конфигурацией. Canonicalization для hash — RFC8785 JSON, SHA-256;
OpenAPI hash — SHA-256 сохранённых исходных bytes, docs hash тоже сохраняется.

## Static and semantic validation

До активации проверить schema_version, checksum, уникальные step IDs, OpenAPI
operation/method/path, обязательные path/query/body поля, types и response
mappings, совместимость output с нормализованным tool schema. Ссылки только на
предыдущие steps без циклов, JSON Pointers существуют/совместимы по схемам.
Разрешены только purpose операций search/detail/prepare/get/cancel/events/history;
неподтверждённая capability не публикуется. Каждый изменяющий HTTP step (в том
числе calculate_estimate POST) требует idempotency binding из исходного context
operation_key в реально существующий параметр/header/body field. Поле операции
и его гарантия idempotency проверяются в OpenAPI/docs/поведении, не выдумываются.
Невалидный binding/тип/лишнее поле/лимит даёт invalid_plan с step/field diagnostic
**до** сети. Тот же key с иными args отвергается persistence.

`deliver_event` — worker-only EventOperation: `output` нормализует payment.succeeded
в BusinessAck, `refund_output` нормализует refund.succeeded в RefundAck из
store-tools.schema.json. Backend выбирает expression по immutable persisted
event.type; steps остаются валидированными HTTP-шагами. Генератор и интегратор
явно связывают реальные event_id/result, fulfillment_outcome/reservation_status
и reason при cannot_fulfill. Validator проверяет оба output, типы и допустимые
сочетания: fulfilled только committed; cannot_fulfill только released/expired с
reason. Processed/already_processed и свободный order_status не доказывают
исполнение. Отсутствие доказуемого mapping приостанавливает зависимое действие;
timeout/lost ack не синтезируют отказ. RefundAck не коммитит резерв оплаты.
Runtime сверяет event ID и контекст исходной оплаченной версии/резерва, не current;
state.md задаёт единую таблицу delivery/fulfillment, fencing и атомарность.

Server context IDs происходят из guarded order intent/event, не аргументов модели.
Executor проверяет intent/version/revision/fencing до применения позднего ответа;
orders policy запрещает конфликтующий reprepare резерва A до mutating HTTP.

Fetch sources (OpenAPI, docs, разрешённые $ref) и executor destinations имеют
отдельные explicit allowlists. Ограничены DNS/IP после resolution, размер/timeout,
response content type и redirects; loopback/private адреса только при явном
разрешении интегратора, metadata всегда запрещены. Защита от DNS rebinding
проверяется при соединении. Redirect не переносит credentials и повторно
проходит policy; отсутствие поддержки redirect даёт явный отказ. Нельзя
расширить разрешения текстом model/store/docs. Ошибки не выдают auth values.

## Lifecycle and API

POST operator candidates с action generate использует Live настроенную модель
с разными A/B OpenAPI/docs. Edit создаёт новый candidate, не меняет active.
Report содержит version_id, spec hash/API version, canonical plan digest,
операции/поля/связи шагов, warnings/errors/unsupported capabilities и health.
Activation требует exact version_id + openapi_hash + plan_digest; транзакционно
сравнивает validation/source revision. Stale/mismatch — 409 без эффекта.
Reject сохраняет предыдущий active. Only operator session, включая report.

При source checksum change или несовместимом runtime response приостанавливается
затронутая capability и transitive dependencies. Prepare/get/cancel/events
не взаимозаменяемы; checkout-only drift оставляет healthy search/chat.
Старые orders привязаны к прежней integration version; executor не переносит
их молча на новую. Settlement для старой версии допускает только ещё валидную
подтверждённую binding, иначе durable retry/review, без потери финансового факта.
Новая активация требует повторной валидации и явного operator tuple.

## Evidence

Аудит опубликованного experiment commit включает DSL/executor/tests/dependencies,
фиксирует переносимые принципы и непереносимые in-memory/Python/auth ограничения.
Live A/B generation и отказ/правка/активация подтверждаются redacted model/protocol
trace и tuple. Component checks отсекают invalid routes/types/refs, missing
mutation binding, malicious URL/metadata/redirect, stale tuple; reject и
checkout-only drift сохраняют предыдущие/здоровые возможности. Не использовать
исторический experiment или fixture plan как доказательство новой Live генерации.
Для A/B проверяются mapping fulfilled+committed, cannot_fulfill+released/expired+
reason, already_processed, outage/lost ack и malformed/unknown outcome. EventOperation
без refund_output либо с недоказуемым typed payment output не активируется.


T07/T09 adapter/offline checks and mandatory later Live evidence are separated
by SPEC Delivery boundaries; static fixture plans never replace production
Live generation. Operator runner/bundle supplies allowed synthetic profile;
missing access leaves Live not_verified without presuming Secret access.
