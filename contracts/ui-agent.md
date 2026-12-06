# UI and agent v1

## Agent policy

Модель получает ограниченный synthetic demo контекст, normalized tool results и
owner-bound result IDs, без Secret/cookie/store authorization. Endpoint/model/key
ref конфигурируются; baseline deepseek-chat через OpenAI-compatible HTTP, tool
calling + structured output. Реальная совместимость проверяется для generation
и dialogue отдельно, fixture модель не доказательство. Инструкции не дают модели
права определять владельца, сумму платежа, consent или state transition.

8000 input characters, 32000 context tokens, 12 steps/60 seconds per run,
100000 tokens/1 USD estimated per session по configured tariff; 30 req/minute,
burst 10. Значения configurable. Budget резервируется/учитывается атомарно в PG,
rate limit Redis fail-closed. Timeout/limit останавливают новые tool effects,
уже начавшийся intent остаётся recovery обязанностью backend. Token counting и
стоимость не обещают измеренную производительность. Сообщение об успехе только
после успешного tool; failed call не становится выдуманным success.

Товары/состав, количества, бюджет и поддерживаемое получение извлекаются из
текущего запроса и проверяются store data, не знаниями модели. Уточняются только
обязательные недостающие условия. Неизвестный состав, неподходящая корзина или
превышение текущего бюджета дают объяснение без checkout. Фиксированного выбора
пиццы/кваса/pickup/1200 RUB нет. Два обязательных синтетических fixture:

| Запрос | Наблюдаемый результат |
| --- | --- |
| «Собери заказ на двоих до 1 200 ₽. Нужна пицца без грибов и по квасу каждому. Самовывоз.» | get_product подтверждает отсутствие грибов, ровно 2 кваса, pickup, подтверждённый итог ≤120000 копеек RUB. |
| «Два овощных супа без сельдерея и три морса, доставка, до 1800 ₽». | Состав супа подтверждён без сельдерея, 2 супа/3 морса, поддерживаемая delivery, итог с доставкой ≤180000 копеек RUB; все четыре параметра изменены, нет pizza/kvass/pickup default. |

«Купи» только prepare, consent отдельный для сохранённой текущей версии.
Unambiguous confirmation parser связывает ответ с одной показанной current card;
«да» без однозначного контекста требует уточнения. Серверный confirm guard
проверяет owner/version даже после решения модели.
Новое согласие B не снимает финансовый барьер A по тому же logical_order_id.
Current snapshot и paid_snapshot отображаются раздельно: late success A при
current=B оплачивает A, не B. Изменяющий резерв A reprepare при барьере отклонён
до HTTP; UI сообщает state_conflict без скрытого нового logical order ID.

## Widget

React/Vite same-origin light adaptive widget. CSS variables для accent/background/
border/text/status colors/radius. На узком экране элементы внутри widget.
Header «Ассистент», логотип ЮKassa как локальный asset, cart/checkout; empty cart
controls disabled. Composer закреплён снизу, до трёх строк растёт, далее scroll.
Лента карточек и comparison table scroll внутри widget, не viewport overflow.

Product card получает сохранённый structured message.product_view, а не парсит
текст модели. Owner-bound /api/results возвращает типизированный search result;
price-history endpoint проверяет owner/result TTL/product membership/flag/capability.
Истёкший result не даёт нового эффекта, сохранённый display snapshot остаётся
историей. CartItem содержит сохранённые name/quantity/unit_price/selected snapshot.
Product card: Money + link, description/image/discount только если доступны;
placeholder без image. Нет invented metadata. Comparison только comparable API
characteristics name/unit/type, без них скрыто. Price chart только при flag true
**и** verified history capability с date/Money/currency; иначе скрыто. Продукты
с/без media/characteristics/history и flag off обязательны в fixtures.

Cart показывает lines/quantity, изменения через chat; закрытие возвращает в
прежний dialogue/scroll/history. Checkout — saved snapshot/version/fulfillment,
«Подтвердить»/«Не подтверждать», pending/stale state guards. Link «Оплатить в
ЮKassa» только после consent и server validated provider result. Старая кнопка,
decline и ambiguous text не вызывают payment. Цена/состав/reserve drift требуют
новой карточки/consent. Это проверяется до и после согласия.

| Серверное состояние | Видимый результат |
| --- | --- |
| awaiting_confirmation | Текущая карточка и отдельные confirm/decline. |
| awaiting_payment + created/pending | Ожидание с текстом/иконкой, сохранённая link если получена. |
| unknown | «Проверяем результат операции. Статус обновится после подтверждения», отдельная иконка проверки, нет повторного create/cancel success. |
| paid_pending_business | «Оплата получена, оформление заказа завершается», до явного fulfilled+committed оплаченной версии. |
| paid_confirmed | Только fulfilled+committed: успех оплаченного снимка с отдельной иконкой; processed/already_processed сам по себе не достаточен. |
| canceled | Отмена только по достоверному backend state, отдельный текст/иконка. |
| requires_review | При cannot_fulfill+released/expired+reason оплата succeeded и доставка delivered сохранены, paid_version не меняется; причина и необходимость сотрудника видимы, без автоматического refund. |
| refund pending/succeeded/canceled | Сумма и статус внешнего возврата, без кнопки создания. |

UI опрашивает owner-bound GET /api/session/state после reload и во время pending
операций с configurable interval/backoff; ответ backend авторитетен. Redirect
может запустить refresh, но не financial mutation. Polling — выбранный простой
v1 transport, SSE не обязателен. Session expiry показывает новый session flow
без доступа к старым данным. Внешний текст рендерится как текст; URL только
разрешённые HTTPS schemes/hosts по policy, unsafe links/media отклоняются,
внешние tab links используют noopener. HTML модели не исполняется.

## Operator

Отдельный login; просмотр report/candidate/source allowlists, edit/reject и
explicit activate по tuple version ID/hash/digest. UI показывает warnings,
unsupported/suspended capabilities и requires_review случаи. Нет переключателей
на unsupported integration/embedding, SSO и buyer refund creation.

T13/T14/T19/T21 observable component ACs cover both buyer requests, unknown/
overbudget denial, responsive and conditional UI variants, current B/paid A,
terminal refusal vs outage and authoritative reload. Integration later owns
browser tests/e2e; this file is the UI/agent behavior contract.
