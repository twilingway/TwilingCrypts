// Explicit verification tool: PNG files are saved only with --save-previews.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const runtimeRequire = require('node:module').createRequire(path.join(root, 'package.json'));
const { ConfigService } = runtimeRequire('@nestjs/config');
const { TBankMarketService } = runtimeRequire('./dist/src/market/tbank-market.service');
const { BybitMarketService } = runtimeRequire('./dist/src/market/bybit-market.service');
const { ChartService } = runtimeRequire('./dist/src/charts/chart.service');
const { CHART_TIMEFRAMES } = runtimeRequire('./dist/src/charts/chart.types');
const { renderMtpChart } = runtimeRequire('./dist/src/charts/mtp-renderer');
const env = runtimeRequire('dotenv').parse(fs.readFileSync(process.argv[3] || path.join(root, '.env')));
const output = process.argv[4] ? path.resolve(process.argv[4]) : null;
const savePreviews = process.argv.includes('--save-previews');
const mib = (bytes) => Math.round(bytes / 1048576 * 100) / 100;
const round = (n) => Math.round(n * 100) / 100;

(async () => {
  const tbank = new TBankMarketService(new ConfigService(env));
  const bybit = new BybitMarketService();
  const charts = new ChartService(tbank, bybit);
  global.gc?.();
  const before = process.memoryUsage();
  const result = { at: new Date().toISOString(), host: require('node:os').hostname(), node: process.version, before, instruments: [] };
  if (output) fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  for (const ticker of ['BTC', 'SBER']) {
    const resolveStart = performance.now();
    let instrument;
    try { instrument = await charts.resolve(ticker); }
    catch (error) { result.instruments.push({ ticker, error: 'resolve_failed', reason: String(error.message || 'unknown').slice(0, 100) }); continue; }
    if (!instrument) { result.instruments.push({ ticker, error: 'not_found' }); continue; }
    const entry = { ticker: instrument.ticker, provider: instrument.provider, resolveMs: round(performance.now() - resolveStart), timeframes: [] };
    const provider = instrument.provider === 'bybit' ? bybit : tbank;
    for (const frame of CHART_TIMEFRAMES) {
      try {
        const start = performance.now();
        const cpu = process.cpuUsage();
        const image = await charts.get(instrument, frame.key);
        const cpuDelta = process.cpuUsage(cpu);
        const coldMs = performance.now() - start;
        const hitStart = performance.now();
        const cached = await charts.get(instrument, frame.key);
        const cacheMs = performance.now() - hitStart;
        const rawStart = performance.now();
        const candles = await provider.candles(instrument, frame.key);
        const quote = await provider.quote(instrument);
        const fetchMs = performance.now() - rawStart;
        const renderStart = performance.now();
        const renderCpu = process.cpuUsage();
        const rendered = renderMtpChart({ instrument, timeframe: frame.key, candles, quote });
        const renderMs = performance.now() - renderStart;
        const renderCpuDelta = process.cpuUsage(renderCpu);
        const row = { timeframe: frame.key, bars: candles.length, bytes: image.png.length, coldMs: round(coldMs), cacheMs: round(cacheMs), sameBufferOnCacheHit: image.png === cached.png, fetchMs: round(fetchMs), renderOnlyMs: round(renderMs), cpuMsCold: round((cpuDelta.user + cpuDelta.system) / 1000), cpuMsRender: round((renderCpuDelta.user + renderCpuDelta.system) / 1000), rssMiB: mib(process.memoryUsage().rss), barTime: image.barTime, cacheUntil: new Date(image.nextCheckAt).toISOString() };
        entry.timeframes.push(row);
        if (savePreviews && output) fs.writeFileSync(path.join(output, `${instrument.ticker}-${frame.key}.png`), rendered);
        global.gc?.();
      } catch (error) {
        entry.timeframes.push({ timeframe: frame.key, error: 'generation_failed', reason: String(error.message || 'unknown').slice(0, 100) });
      }
    }
    const valid = entry.timeframes.filter((row) => row.bytes);
    entry.cache5Bytes = valid.slice(0, 5).reduce((sum, row) => sum + row.bytes, 0);
    entry.cache6Bytes = valid.reduce((sum, row) => sum + row.bytes, 0);
    entry.cache5MiB = mib(entry.cache5Bytes);
    entry.cache6MiB = mib(entry.cache6Bytes);
    result.instruments.push(entry);
  }
  global.gc?.();
  result.after = process.memoryUsage();
  result.peakRssMiB = round(process.resourceUsage().maxRSS / 1024);
  result.retainedRssDeltaMiB = mib(result.after.rss - before.rss);
  result.retainedExternalDeltaMiB = mib(result.after.external - before.external);
  result.runtimeCacheStorage = 'RAM only';
  if (output) fs.writeFileSync(path.join(output, 'benchmark.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  if (result.instruments.some((item) => item.error || item.timeframes.some((row) => row.error))) process.exitCode = 1;
})().catch(() => { console.error('Benchmark failed without exposing request credentials'); process.exitCode = 1; });
