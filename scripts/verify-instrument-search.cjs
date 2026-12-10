// Read-only live market checks; Telegram responses are captured locally.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(process.argv[2]);
const runtime = require('node:module').createRequire(path.join(root, 'package.json'));
runtime('reflect-metadata');
const { ConfigService } = runtime('@nestjs/config');
const env = runtime('dotenv').parse(fs.readFileSync(process.argv[3]));
const config = new ConfigService(env);
const { TBankMarketService } = runtime('./dist/src/market/tbank-market.service');
const { BybitMarketService } = runtime('./dist/src/market/bybit-market.service');
const { MoexMarketService } = runtime('./dist/src/market/moex-market.service');
const { ChartService } = runtime('./dist/src/charts/chart.service');
const { ChartTelegramService } = runtime('./dist/src/telegram/chart-telegram.service');
const { IndexWidgetService } = runtime('./dist/src/telegram/index-widget.service');

(async () => {
  const bank = new TBankMarketService(config);
  const charts = new ChartService(bank, new BybitMarketService());
  const vtb = await charts.resolve('VTB');
  assert.equal(vtb?.ticker, 'VTBR');
  assert.equal(vtb?.provider, 'tbank');
  assert.equal((await charts.resolve('ВТБ'))?.ticker, 'VTBR');
  const names = await charts.search('Банк');
  assert(names.length > 0 && names.length <= 10);
  const btc = await charts.search('BTC');
  assert(btc.some(item => item.provider === 'bybit' && item.ticker === 'BTCUSDT'));
  const replies = [], photos = [], removed = [];
  const posts = {
    current: () => ({}), markBotPost: async () => {}, removeCommand: async () => true,
    setIndexPaused: async () => {},
    photo: async (_ctx, png, extra) => photos.push({ bytes: png.length, caption: extra.caption }),
    text: async (_ctx, text, extra) => replies.push({ text, keyboard: extra.reply_markup }),
  };
  const ctx = {
    chat: { id: 1 }, botInfo: { id: 2 }, message: { message_id: 3 },
    reply: async (text, extra) => { replies.push({ text, keyboard: extra?.reply_markup }); return { message_id: 4 }; },
    sendChatAction: async () => {}, answerCbQuery: async () => {},
    telegram: { deleteMessage: async (...args) => removed.push(args) },
  };
  const telegram = new ChartTelegramService(charts, posts);
  await telegram.search(ctx, 'ВТБ');
  assert(replies.at(-1).keyboard.inline_keyboard.flat().some(button => button.callback_data === 'pick:tbank:share:VTBR:1h'));
  const index = new IndexWidgetService({}, {}, posts, {}, new MoexMarketService(config), bank);
  await index.show(ctx, 'moex');
  const table = replies.at(-1);
  const lines = table.text.split('\n').map(line => line.replace(/<\/?(?:b|code)>/g, '').replace(/\u00a0/g, ' '));
  assert.equal(new Set(lines.slice(1).map(line => line.indexOf('%'))).size, 1);
  const buttons = table.keyboard.inline_keyboard.flat().filter(button => button.callback_data.startsWith('quote:'));
  assert.equal(buttons.length, 10);
  assert(table.text.includes('<b>Акция</b>'));
  assert(!table.text.includes('<pre>'));
  assert(!table.text.includes('задержка'));
  charts.warm = () => {}; // Avoid fetching five unrelated timeframes in the probe.
  await telegram.pickInstrument({ ...ctx, message: undefined, callbackQuery: {
    data: 'quote:tbank:share:VTBR:1h',
    message: { message_id: 4, chat: ctx.chat, from: { id: 2 } },
  } });
  assert.equal(photos.length, 1);
  assert(photos[0].caption.startsWith('VTBR'));
  assert.equal(removed.length, 0, 'Index must survive chart selection');
  console.log(JSON.stringify({ at: new Date().toISOString(), alias: vtb.ticker,
    nameSearch: names.map(item => ({ ticker: item.ticker, name: item.name })),
    cryptoSearch: btc, moex: table, selectedChart: photos[0],
    telegramMessagesSent: 0, checksPassed: true }, null, 2));
})().catch(error => { console.error(String(error.message || 'Search verification failed')); process.exitCode = 1; });
