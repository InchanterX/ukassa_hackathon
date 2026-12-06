# ukassa

ukassa — диалоговый интерфейс продаж для интернет-магазина. Покупатель описывает задачу обычными словами, уточняет состав и бюджет, выбирает товары и подтверждает заказ. Приложение связывает диалог с каталогом магазина, резервированием и оплатой через ЮKassa. В операторском интерфейсе настраиваются подключения и версии интеграции.

Приложение разворачивается в вашей инфраструктуре. Каталог, цены, остатки и исполнение заказа остаются в системе магазина; ukassa хранит диалоги, выбранные позиции, версии заказов и историю платёжных операций. Для одного магазина используется отдельная установка со своими подключениями и секретами.

## Подключение к продукту

### API магазина и внешние сервисы

Для подключения магазина нужны адрес его HTTP API, OpenAPI-описание и документация операций. Через них ukassa связывает поиск, карточки товаров, подготовку заказа, проверку состояния и отмену с методами вашей системы. Подготовка заказа может состоять из одного запроса или нескольких связанных шагов — например, расчёта стоимости и последующего резервирования.

Источником суммы и доступности служит ответ магазина. Описание товара, варианты, состав, способы получения и дополнительные характеристики передаются в нормализованном виде. Список операций и форматы данных описаны в [контракте магазина](contracts/store-mcp.md) и [JSON Schema инструментов](contracts/store-tools.schema.json).

Для диалога и генерации интеграции подключается модель с совместимым интерфейсом chat completions. Для платежей задаётся MCP endpoint ЮKassa и отдельный серверный токен. Реквизиты магазина, модели и платёжного провайдера хранятся раздельно.

### Развёртывание

[Helm chart](charts/ukassa) устанавливает приложение, Service, HTTPS Ingress, PostgreSQL и Redis. Вместо встроенных PostgreSQL и Redis можно использовать внешние сервисы.

Создайте файл `values.product.yaml` с параметрами вашего окружения:

```yaml
host: assistant.shop.example
publicOrigin: https://assistant.shop.example
tlsSecret: ukassa-tls

store:
  mode: openapi_autogenerate
  url: https://api.shop.example
  openapiUrl: https://api.shop.example/openapi.json
  docsUrl: https://api.shop.example/docs
  allowlist:
    - https://api.shop.example
  secret: ukassa-store

model:
  url: https://model.example/v1
  name: deepseek-chat
  secret: ukassa-model

payment:
  url: https://mcp.yookassa.ru/hackathon
  profile: test
  secret: ukassa-yookassa

operatorSecret: ukassa-operator
```

Адреса `*.example` заменяются адресами ваших сервисов. Для модели также задайте `tariff.inputUsdPerMillion` и `tariff.outputUsdPerMillion`: стоимость миллиона входных и выходных токенов в USD, десятичными строками. Хотя бы одна ставка должна быть положительной; по этим значениям рассчитывается бюджет сессии.

В namespace установки подготовьте Kubernetes Secrets:

| Имя по умолчанию | Ключ | Назначение |
| --- | --- | --- |
| `ukassa-store` | `api-token` | Авторизация в API магазина |
| `ukassa-model` | `api-key` | Авторизация у провайдера модели |
| `ukassa-yookassa` | `mcp-token` | Bearer-токен MCP ЮKassa |
| `ukassa-operator` | `password-hash` | Argon2id-хеш пароля оператора |
| `ukassa-postgresql` | `password` | Пароль PostgreSQL |
| `ukassa-redis` | `password` | Пароль Redis |
| `ukassa-tls` | `tls.crt`, `tls.key` | Сертификат и ключ HTTPS |

Имена Secrets настраиваются через values; имена ключей фиксированы. Значения реквизитов передаются через Secret references, а не через values или клиентский код. Полный перечень находится в [инвентаре секретов](deploy/secrets.yaml).

Укажите опубликованный образ приложения из своего registry и установите release:

```bash
export UKASSA_IMAGE='registry.example.com/commerce/ukassa:your-release'

helm upgrade --install ukassa ./charts/ukassa \
  --namespace ukassa --create-namespace \
  -f values.product.yaml \
  --set-string image="$UKASSA_IMAGE" \
  --wait --timeout 5m

kubectl -n ukassa rollout status deployment/ukassa-app
```

Образ собирается по корневому [Dockerfile](Dockerfile); в `image` можно передать ссылку с OCI digest `image@sha256:…`. DNS для `host` должен вести на Ingress вашего кластера. `publicOrigin` задаёт тот же внешний HTTPS origin, включая порт, если он отличается от стандартного.

Миграции выполняются init-контейнером перед запуском приложения. PostgreSQL хранит долговременное состояние, Redis обслуживает ограничения запросов и бюджетов. Проверка `/health/live` показывает состояние процесса, `/health/ready` — готовность локальных зависимостей. Эти endpoints не обращаются к магазину, модели или платёжному провайдеру.

Подробности установки, обновления, хранения данных и восстановления собраны в [руководстве по эксплуатации](docs/operations.md).

### Настройка интеграции магазина

В операторском интерфейсе указываются источники OpenAPI и документации. На их основе создаётся версия интеграции: отображение методов API магазина на операции ukassa, преобразования аргументов и ответов, связи между шагами.

Версия проходит проверку схем и семантики. Оператор просматривает отчёт с привязками полей, диагностикой и контрольными суммами, после чего активирует конкретную версию. Активация относится к точному сочетанию версии, исходных документов и плана. При изменении API новая версия проходит тот же цикл; существующие заказы сохраняют ссылку на свою версию интеграции.

Для серверного развёртывания используются два файла конфигурации:

- `INTEGRATION_POLICY_FILE` — политика разрешённых операций, привязанная к контрольным суммам OpenAPI и документации.
- `EXECUTOR_BINDINGS_FILE` — серверные реквизиты выполнения, правила повторов и ограничения HTTP-вызовов.

Файлы монтируются в приложение отдельно; пути задаются переменными окружения. Их формат описан в документации [жизненного цикла интеграции](server/src/modules/integration/README.md) и [исполнителя](server/src/modules/executor/README.md). Эти настройки относятся к конфигурации Pod, а не к произвольным дополнительным ключам Helm values.

### Интерфейс на сайте

Покупательский интерфейс можно использовать как страницу приложения или включить в собственный React-интерфейс. [Компонент виджета](web/src/widget/index.tsx) объединяет диалог, карточки товаров, корзину и подтверждение заказа. Подключение UI-модулей и общий layout находятся в [точке входа frontend](web/src/main.tsx).

Браузер работает с API на том же origin: `widget.embedding.mode: same_origin`. При размещении внутри существующего сайта reverse proxy направляет `/api/*` и `/mcp` в ukassa, а frontend обращается к относительным URL. Внешний HTTPS origin сайта должен совпадать с `publicOrigin`. Секреты внешних сервисов остаются на backend.

Для собственного интерфейса доступны [Browser API](contracts/browser-api.yaml) и [типизированный клиент](web/src/client.ts). Пример обращения из браузера на том же origin:

```javascript
async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

const session = await post('/api/session', {});
await post('/api/chat/runs', {
  conversation_id: session.conversation.id,
  text: 'Подберите набор на двоих с доставкой',
  operation_key: crypto.randomUUID(),
});

const response = await fetch('/api/session/state', {
  credentials: 'same-origin',
});
if (!response.ok) throw new Error(`HTTP ${response.status}`);
const state = await response.json();
```

`operation_key` создаётся для пользовательского действия и сохраняется при повторе того же запроса. Для нового действия нужен новый ключ. После перезагрузки интерфейс восстанавливается из `/api/session/state`: истории, корзины, заказов и платёжных состояний на сервере.

Подтверждение заказа и запуск платежа — отдельные действия. Согласие относится к конкретной версии состава и суммы. Изменение заказа требует подтверждения новой версии. Состояние оплаты берётся с backend, а переход по платёжной ссылке или возврат на сайт не используется как подтверждение успеха.

## Кастомизация

### Внешний вид и покупательский сценарий

Оформление виджета задаётся в [widget.css](web/src/widget/widget.css). CSS-переменные `.widget` управляют цветами, границами и скруглениями:

```css
.widget {
  --w-accent: #1d6b52;
  --w-bg: #ffffff;
  --w-border: #dce5df;
  --w-text: #183127;
  --w-status: #a03928;
  --w-radius: 12px;
}
```

Тексты, расположение карточек и отображение корзины меняются в [компоненте виджета](web/src/widget/index.tsx) и [его компонентах](web/src/widget/components.tsx). Общая типографика и ширина страницы — в [style.css](web/src/style.css). Операторский интерфейс имеет отдельные [компоненты](web/src/operator/index.tsx) и [стили](web/src/operator/operator.css).

Предметная настройка магазина задаётся интеграцией: поддержанные фильтры, варианты товара, состав, получение заказа, сроки резервирования и дополнительные характеристики. Диалог уточняет неоднозначные запросы; актуальные цены и ограничения проверяются через серверные операции магазина. Возможности интерфейса определяются состоянием backend, поэтому собственный frontend использует те же проверки согласия и версии заказа.

### Подключения и режимы

Все значения по умолчанию находятся в [values.yaml](charts/ukassa/values.yaml), допустимые типы и диапазоны — в [values.schema.json](charts/ukassa/values.schema.json). Файл окружения переопределяет только нужные параметры; остальные наследуются из chart. Неизвестные ключи отклоняются схемой.

| Параметр | Значение и назначение |
| --- | --- |
| `image` | Ссылка на образ приложения: tag или OCI digest |
| `replicas` | Число реплик, целое от `1`; по умолчанию `1` |
| `host` | DNS-имя для Ingress без схемы и пути |
| `publicOrigin` | HTTPS origin без пути, query и завершающего `/` |
| `tlsSecret` | Имя Secret с TLS-сертификатом |
| `store.mode` | `openapi_autogenerate` — интеграция по OpenAPI и документации |
| `store.url` | Базовый URL API магазина |
| `store.openapiUrl` | URL OpenAPI-описания |
| `store.docsUrl` | URL документации магазина |
| `store.allowlist` | Непустой список разрешённых адресов магазина |
| `store.secret` | Secret с ключом `api-token` |
| `widget.embedding.mode` | `same_origin` — интерфейс и API на одном origin |
| `model.url` | Базовый, версионированный или полный URL `/chat/completions` |
| `model.name` | Идентификатор модели; по умолчанию `deepseek-chat` |
| `model.secret` | Secret с ключом `api-key` |
| `payment.url` | Точный URL платёжного MCP-сервера |
| `payment.profile` | `test` — тестовый платёжный профиль |
| `payment.secret` | Secret с ключом `mcp-token` |
| `operatorSecret` | Secret с ключом `password-hash` |
| `features.storeEnabled` | `true` или `false`, по умолчанию `true` |
| `features.paymentsEnabled` | `true` или `false`, по умолчанию `true` |

Флаги управляют доступностью возможностей. Они не заменяют проверку контракта интеграции, прав пользователя, актуального резерва и согласия на оплату. Для отдельного магазина меняются endpoint и реквизиты подключения; платежный токен не передаётся браузеру или модели.

### PostgreSQL и Redis

Для встроенной PostgreSQL используются `postgres.internal: true`, Service `ukassa-postgresql` и сохраняемый PVC. Для встроенной Redis — `redis.internal: true` и Service `ukassa-redis`.

Пример подключения к внешним сервисам:

```yaml
postgres:
  internal: false
  host: postgres.database.svc.cluster.local
  user: ukassa
  database: ukassa
  secret: ukassa-postgresql

redis:
  internal: false
  host: redis.cache.svc.cluster.local
  secret: ukassa-redis
```

При `internal: false` chart не создаёт соответствующий сервер и Service; для PostgreSQL также не создаётся PVC. Адреса и пароли внешних сервисов передаются приложению через те же настройки.

| Параметр | По умолчанию | Назначение |
| --- | --- | --- |
| `postgres.internal` | `true` | Встроенная PostgreSQL |
| `postgres.host` | `ukassa-postgresql` | Имя сервиса или внешний адрес |
| `postgres.user` / `postgres.database` | `ukassa` / `ukassa` | Пользователь и база данных |
| `postgres.secret` | `ukassa-postgresql` | Secret с `password` |
| `postgres.image` | Закреплённый образ PostgreSQL | Образ встроенного сервера |
| `postgres.storage` | `10Gi` | Размер PVC |
| `postgres.storageClass` | `""` | StorageClass кластера по умолчанию; иначе конкретное имя |
| `redis.internal` | `true` | Встроенная Redis |
| `redis.host` | `ukassa-redis` | Имя сервиса или внешний адрес |
| `redis.secret` | `ukassa-redis` | Secret с `password` |
| `redis.image` | Закреплённый образ Redis | Образ встроенного сервера |
| `migrationWaitSeconds` | `120` | Ожидание блокировки миграций |

PVC PostgreSQL сохраняется при удалении или уменьшении StatefulSet. Резервное копирование и проверка восстановления настраиваются отдельно. После ротации Secret выполняется перезапуск Pod приложения, чтобы загрузить новые значения.

### Сеть, ресурсы и health checks

| Параметр | По умолчанию | Допустимые значения |
| --- | --- | --- |
| `ports.app` | `8080` | Порт приложения, `1024–65535` |
| `ports.service` | `80` | Порт Service, `1–65535` |
| `ports.postgres` | `5432` | Порт PostgreSQL, `1–65535` |
| `ports.redis` | `6379` | Порт Redis, `1–65535` |
| `probes.startup` | `2 / 60 / 2` | `periodSeconds / failureThreshold / timeoutSeconds` |
| `probes.readiness` | `5 / 3 / 2` | Те же три положительных целочисленных параметра |
| `probes.liveness` | `10 / 3 / 2` | Те же три положительных целочисленных параметра |

В `resources.app`, `resources.migration`, `resources.postgres` и `resources.redis` задаются `requests` и `limits` для CPU и памяти. Например:

```yaml
replicas: 2
resources:
  app:
    requests: {cpu: 500m, memory: 512Mi}
    limits: {cpu: '2', memory: 2Gi}
```

Реплики используют общую PostgreSQL и Redis. Блокировки заказов, ключи операций и аренды фоновых задач находятся на сервере и действуют между репликами.

### Лимиты и хранение данных

| Параметр | По умолчанию | Назначение |
| --- | --- | --- |
| `limits.inputCharacters` | `8000` | Максимальная длина сообщения |
| `limits.contextTokens` | `32000` | Бюджет контекста модели |
| `limits.stepsPerTurn` | `12` | Число шагов модели и вызовов инструментов за ход |
| `limits.turnSeconds` | `60` | Время обработки хода |
| `limits.sessionTokens` | `100000` | Бюджет токенов сессии |
| `limits.sessionUsd` | `'1'` | Денежный бюджет сессии в USD, десятичная строка |
| `limits.requestsPerMinute` | `30` | Ограничение частоты запросов |
| `limits.burst` | `10` | Размер кратковременного всплеска запросов |
| `tariff.inputUsdPerMillion` | `'0'` | Тариф входных токенов в USD за миллион |
| `tariff.outputUsdPerMillion` | `'0'` | Тариф выходных токенов в USD за миллион |
| `retention.sessionSeconds` | `86400` | Срок гостевой сессии |
| `retention.dialogueSeconds` | `2592000` | Срок хранения диалога |
| `retention.reservationSeconds` | `7200` | Запрашиваемый срок резерва |
| `retention.financialSeconds` | `0` | `0` отключает автоматическое удаление финансовой истории |
| `retention.paymentSeconds` | `0` | Настройка хранения платёжных данных; срок платежа определяется провайдером отдельно |

Лимиты количества и времени — положительные целые числа. `financialSeconds` и `paymentSeconds` допускают `0`. Бюджеты и тарифы передаются строками, чтобы не терять точность при обработке денежных значений. Срок сессии, срок резерва и срок платежа — разные величины: завершение диалога не отменяет финансовую операцию.

## Как устроено приложение

Покупательский запрос проходит через диалоговый агент, инструменты магазина и серверную политику заказа. Модель предлагает действия, а backend проверяет их аргументы, права и состояние. План интеграции ограничивает допустимые HTTP-операции и преобразует ответы магазина в общие типы.

| Часть системы | Ответственность | Документация |
| --- | --- | --- |
| Диалог и UI | Сообщения, уточнения, карточки товаров, корзина и согласие | [UI-контракт](contracts/ui-agent.md), [виджет](web/src/widget/index.tsx) |
| Агент | Обработка намерения и выбор серверных инструментов | [Модуль agent](server/src/modules/agent/README.md) |
| Модель | Chat completions, структурированные ответы, лимиты и учёт стоимости | [Модуль model](server/src/modules/model/README.md) |
| Интеграция | Источники API, версии планов, проверка и активация | [Контракт](contracts/integration.md), [модуль integration](server/src/modules/integration/README.md) |
| Исполнитель | Выполнение шагов плана, нормализация и контроль HTTP-вызовов | [Модуль executor](server/src/modules/executor/README.md) |
| Заказы | Состав, резерв, неизменяемые версии, согласие и финансовые барьеры | [Модуль orders](server/src/modules/orders/README.md), [модель состояния](contracts/state.md) |
| Платёжный контур | Создание платёжной попытки, сверка статуса и связь с заказом | [Платёжный контракт](contracts/payment-mcp.md) |
| Доставка событий | Передача результата оплаты и возврата в магазин с повторной доставкой | [Модуль outbox](server/src/modules/outbox/README.md) |
| Хранение | PostgreSQL, транзакции, миграции и долговременные задания | [Persistence](server/src/platform/persistence/README.md) |
| Доступ и эксплуатация | Сессии, роли, Origin, rate limits и наблюдаемость | [Security](server/src/platform/security/README.md), [runtime](server/src/platform/runtime/README.md) |

Суммы хранятся как `Money`: целое число минимальных денежных единиц строкой и код валюты, например `{ "minor": "125000", "currency": "RUB" }`. Денежные вычисления не используют floating point. Текущая версия заказа отделена от оплаченной: поздний ответ провайдера относится к исходному снимку, даже если покупатель уже изменил корзину.

Финансовое состояние, оплаченная версия и событие outbox записываются атомарно. Повторная доставка сохраняет идентичность события, а потерянный ответ внешнего сервиса переводит операцию в состояние сверки. Отсутствие ответа не считается доказательством отказа и не разрешает создание второй независимой оплаты.

### Собственный frontend и MCP-клиент

Browser API работает с гостевой сессией в `Secure`, `HttpOnly`, `SameSite=Lax` cookie. Операторская сессия отделена от покупательской. Полный список маршрутов, схем запросов и ошибок находится в [OpenAPI](contracts/browser-api.yaml).

Для программного доступа к операциям магазина используется `/mcp` со стандартным согласованием протокола и отдельным bearer credential, привязанным к владельцу сессии и магазину. Credential выдаётся через `/api/session/mcp-tokens`; его права не заменяются браузерной cookie.

MCP-интерфейс магазина предоставляет `search_products`, `get_product`, `prepare_order`, `get_order` и `cancel_order`. Это интерфейс ukassa для работы с магазином; внешний MCP ЮKassa подключается отдельно для платёжных операций. Схемы и правила доступа описаны в [Store MCP](contracts/store-mcp.md).

## Документация

- [Функциональная спецификация](SPEC.md) — пользовательские сценарии и инварианты.
- [Browser API](contracts/browser-api.yaml) — подключение собственного интерфейса.
- [Контракты магазина](contracts/store-mcp.md) и [плана интеграции](contracts/integration.md) — адаптация HTTP API.
- [Состояния заказов и платежей](contracts/state.md) — версии, согласие, резервы и переходы.
- [Helm values](charts/ukassa/values.yaml) и [их схема](charts/ukassa/values.schema.json) — конфигурация установки.
- [Эксплуатация](docs/operations.md) — обновление, хранение и восстановление.
- [Docker Compose](compose.yaml) — окружение локальных проверок.
