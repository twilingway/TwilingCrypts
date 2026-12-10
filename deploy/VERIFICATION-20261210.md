# Проверка восстановления 10.12.2026

Сервис перенесён на VDS `80.85.246.160` (`tmeet.ru`) и работает как
`twilingcrypts-bot.service`, пользователь `twilingcrypts`, автозапуск включён.
Сборка: `/opt/twilingcrypts-bot/releases/20261210-restore`.

- `https://twilingcrypts-bot.twiling.ru/` и `/api/health`: HTTP 200.
- TLS 1.3, сертификат Let's Encrypt для нужного домена действителен до 10.03.2027;
  настроено автоматическое обновление с reload Nginx.
- Telegram `getMe`: HTTP 200, `TwilingCrypts_bot`.
- `getWebhookInfo`: `/bot`, IP `80.85.246.160`, очередь 0.
  До переноса Telegram использовал `77.73.70.248`, `Connection refused`, очередь 64.
  При регистрации очередь намеренно не удалялась.
- Webhook без секрета: HTTP 403; с секретом и пустым обновлением: HTTP 200.
- CoinMarketCap: HTTP 200, `error_code=0`, топ-10 получен с действующим ключом.
- Кеши работающей службы: CoinMarketCap 10, Binance 3769, Bitfinex 334.
- Старый Bitfinex `api.bitfinex.com`: HTTP 403. В приложении заменён на
  `api-pub.bitfinex.com`, откуда успешно загружены котировки.
- `/start`, `/help`, `/index`, `!BTC`, `!ETH`, `!TON`: ответы сформированы на VDS
  с реальными котировками и локальным перехватом ответов. Тестовые сообщения
  в пользовательские чаты не отправлялись. Ручной диалог в Telegram Desktop
  отдельно не проверялся.
- Проверка с Windows через существующее правило tmeet `codex*.exe`:
  внешний IP `80.85.246.160`; Telegram, CoinMarketCap и health HTTP 200;
  отдельный процесс зафиксирован в `appTraffic`, received 97455, sent 20776 байт.
  Четыре WSS-канала активны, SHA-256 профиля до/после совпал.
  TLS-проверка явно включена. Временная копия проверочного EXE удалена.
- `tmeet.ru` и `mtp.twiling.ru`: HTTP 200 после установки.
  VPN gateway PID `195479`, `NRestarts=0`, без перезапуска.
- Бот `NRestarts=0`, ошибок в проверенном журнале нет.
- RAM бота меняется: наблюдалось 55–135 МиБ, последний замер 77 МиБ,
  systemd MemoryPeak 147 МиБ. Лимит службы 220 МиБ, JS heap 128 МиБ.
- Последний замер VDS: RAM 956 МиБ всего, available 281 МиБ; swap отсутствует.
  Диск: 1.6 ГБ доступно, занято 84%.

Локальные проверки: сборка, 7 Jest-тестов, Prettier и `git diff --check` прошли.
SHA-256 архива и `dist/src/main.js` совпадает с файлами на VDS.

Архив runtime SHA-256:
`80bda461f2e009dd03d878cbb701933960445b06f67cad7989c80270cdaaa8d7`.

Подробные результаты текущего запуска находятся в игнорируемом `artifacts`:
`deployment-check.json`, `vpn-probe-result.json`. Существовавшее изменение
`.env.example` сохранено и дополнено.
