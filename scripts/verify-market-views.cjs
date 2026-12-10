process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(process.argv[2]);
const runtimeRequire = require('node:module').createRequire(path.join(root, 'package.json'));
const { ConfigService } = runtimeRequire('@nestjs/config');
const { HttpService } = runtimeRequire('@nestjs/axios');
const axios = runtimeRequire('axios');
const { TBankMarketService } = runtimeRequire('./dist/src/market/tbank-market.service');
const { BybitMarketService } = runtimeRequire('./dist/src/market/bybit-market.service');
const { MoexMarketService } = runtimeRequire('./dist/src/market/moex-market.service');
const { TasksService } = runtimeRequire('./dist/src/tasks/tasks.service');
const { IndexWidgetService } = runtimeRequire('./dist/src/telegram/index-widget.service');
const { renderMtpChart, prepareMtpChart } = runtimeRequire('./dist/src/charts/mtp-renderer');
const { MTP_PERIODS } = runtimeRequire('./dist/src/charts/mtp-periods');
const env = runtimeRequire('dotenv').parse(fs.readFileSync(process.argv[3]));
const config = new ConfigService(env);
const output = path.resolve(process.argv[4]);

(async () => {
  fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  const bank = new TBankMarketService(config), bybit = new BybitMarketService(), moex = new MoexMarketService(config);
  const tasks = new TasksService(config, new HttpService(axios.create({ timeout: 15000 })));
  await tasks.onModuleInit();
  const captures = [];
  const posts = { text: async (_ctx, text, extra) => { captures.push({ kind: extra.__indexKind, text, pause: extra.reply_markup }); }, setIndexPaused: async () => {}, removeCommand: async () => true };
  const widget = new IndexWidgetService(tasks, bybit, posts, {}, moex, bank);
  const ctx = { chat: { id: 1 }, message: { message_id: 1 } };
  for (const kind of ['crypto', 'moex', 'imoex']) await widget.show(ctx, kind);
  const report = { at: new Date().toISOString(), widgets: captures, charts: [], periodCount: MTP_PERIODS.length, pngsAreVerificationArtifactsOnly: true };
  for (const [ticker, timeframe] of [['BTCUSDT.P', '1d'], ['SBER', '4h']]) {
    const provider = ticker === 'SBER' ? bank : bybit;
    const instrument = await provider.resolve(ticker);
    if (!instrument) throw new Error('Verification instrument not found');
    const candles = await provider.candles(instrument, timeframe);
    const quote = await provider.quote(instrument);
    const data = { instrument, timeframe, candles, quote };
    const prepared = prepareMtpChart(data);
    let error = 0;
    for (const line of prepared.lines) {
      for (let index = prepared.from; index < candles.length; index++) {
        if (index < line.period - 1) continue;
        const exact = candles.slice(index + 1 - line.period, index + 1).reduce((sum, candle) => sum + candle.close, 0) / line.period;
        error = Math.max(error, Math.abs(exact - line.values[index]));
      }
    }
    const first = prepared.lines.filter((line) => Number.isFinite(line.values[prepared.from])).length;
    const last = prepared.lines.filter((line) => Number.isFinite(line.values[candles.length - 1])).length;
    const file = `${instrument.ticker}-${instrument.market}-${timeframe}.png`;
    const png = renderMtpChart(data);
    fs.writeFileSync(path.join(output, file), png);
    const chart = { ticker: instrument.ticker, market: instrument.market, timeframe, loadedBars: candles.length, visibleBars: prepared.visible.length, warmupBarsBeforeVisible: prepared.from, firstVisibleValidLines: first, lastVisibleValidLines: last, expectedLines: MTP_PERIODS.length, maxAbsoluteErrorAgainstDirectSma: error, png: file, bytes: png.length };
    report.charts.push(chart);
    if (first !== MTP_PERIODS.length || last !== MTP_PERIODS.length || error > 0.00001) throw new Error('Incomplete SMA calculation');
  }
  fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
})().catch(error => { console.error(String(error.message || 'Market verification failed')); process.exitCode = 1; });
