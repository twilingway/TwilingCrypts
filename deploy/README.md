# TwilingCrypts на VDS tmeet.ru

Сервис работает через установленный Node.js 22 и systemd. HTTPS принимает Nginx.

| Компонент | Адрес |
| --- | --- |
| Публичный сайт | https://twilingcrypts-bot.twiling.ru |
| Проверка состояния и количества загруженных котировок | /api/health |
| Telegram webhook | /bot → 127.0.0.1:3031 |
| NestJS / статическая страница | 127.0.0.1:3030 |
| systemd | twilingcrypts-bot.service |
| Пользователь | twilingcrypts |
| Активная сборка | /opt/twilingcrypts-bot/current |
| Секреты (root, 0600) | /etc/twilingcrypts-bot/bot.env |

Telegram обращается к webhook по HTTPS и передаёт секретный заголовок. Регистрация
webhook ожидается при запуске; очередь обновлений не удаляется. TELEGRAM_WEBHOOK_IP
фиксирует новый IP VDS, чтобы Telegram сразу перестал использовать старый DNS-кеш.
Исходящие запросы бота к Telegram идут с VDS. Домашний Telegram и проверочный
процесс обращаются к Telegram через существующий клиент и шлюз tmeet.

CoinMarketCap, Binance и Bitfinex загружаются сразу при старте. Затем Binance и
Bitfinex обновляются каждую минуту, CoinMarketCap — каждые пять минут. При сетевой
ошибке сохраняется последний кеш. Данные не сохраняются на диск.

## Сборка и первоначальная установка

1. `npm ci`, `npm run build`, `npm test -- --runInBand`.
2. Скопировать `client` в `dist/client`. Упаковать `dist`, `package.json`,
   `package-lock.json`; зависимости production установить на Linux через `npm ci
   --omit=dev --ignore-scripts --no-audit --no-fund`. Windows node_modules не переносить.
3. Скрипты `prepare-https.sh` и `install-runtime.sh` описывают первую установку
   10.12.2026 с фиксированными путями staging и release. Они намеренно прекращают
   работу, если целевые файлы уже существуют; повторно поверх работающего сервиса
   их не запускать. Токены передаются отдельно и не входят в архив приложения.
4. Проверить `systemctl status twilingcrypts-bot`, `/api/health`, Telegram
   `getMe`/`getWebhookInfo`, отказ webhook без секрета и доступ через VPN.

Сертификат Let's Encrypt обновляет certbot; deploy-hook проверяет конфигурацию
Nginx и делает reload. VPN-шлюз, конференции и сайт котировок mtp.twiling.ru имеют
собственные службы/маршруты. Для установки бота их перезапуск не требуется.

## Обновление и откат

Новую сборку помещать в отдельный каталог `releases`, сохранять старый каталог,
менять симлинк `current` и перезапускать только `twilingcrypts-bot.service`.
Для отката вернуть прежний симлинк и перезапустить эту же службу.

Для отключения первой установки: `systemctl disable --now twilingcrypts-bot`.
При необходимости удалить только симлинк
`/etc/nginx/sites-enabled/twilingcrypts-bot.twiling.ru`, затем выполнить
`nginx -t && systemctl reload nginx`. Секреты и сборки сохранить для восстановления.
Остановка бота сама по себе не удаляет Telegram webhook.
