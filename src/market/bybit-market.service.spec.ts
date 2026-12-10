import axios from 'axios';
import { ChartTimeframe, MarketInstrument } from '../charts/chart.types';
import { BybitMarketService } from './bybit-market.service';

jest.mock('axios');
const get = axios.get as jest.MockedFunction<typeof axios.get>;
const NOW = 1_800_000_000_000;
const instrument: MarketInstrument = {
  provider: 'bybit',
  market: 'spot',
  uid: 'spot:BTCUSDT',
  ticker: 'BTCUSDT',
  name: 'Bitcoin',
  currency: 'USDT',
  minPriceIncrement: 0.1,
};

function reply(result: Record<string, unknown>, extra = {}) {
  return { data: { retCode: 0, time: NOW, result, ...extra } };
}

function metadata(symbol = 'BTCUSDT', category = 'spot', extra = {}) {
  return reply({
    category,
    list: [
      {
        symbol,
        baseCoin: 'BTC',
        quoteCoin: symbol.endsWith('USD') ? 'USD' : 'USDT',
        status: 'Trading',
        fullName: 'Bitcoin',
        priceFilter: { tickSize: '0.10' },
        ...extra,
      },
    ],
  });
}

function bar(time = NOW, extra: unknown[] = []) {
  return [String(time), '100', '110', '90', '105', '12.5', '1250', ...extra];
}

function klines(rows: unknown[], category = 'spot', symbol = 'BTCUSDT') {
  return reply({ category, symbol, list: rows });
}

describe('BybitMarketService', () => {
  let service: BybitMarketService;

  beforeEach(() => {
    jest.clearAllMocks();
    get.mockReset();
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    service = new BybitMarketService();
  });

  afterEach(() => jest.restoreAllMocks());

  it('resolves !BTC to the exact Bybit spot instrument and caches aliases', async () => {
    get.mockResolvedValue(metadata());
    expect(await service.resolve('!btc')).toEqual(instrument);
    expect(await service.resolve('BTCUSDT')).toEqual(instrument);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(
      'https://api.bybit.com/v5/market/instruments-info',
      expect.objectContaining({
        params: { category: 'spot', symbol: 'BTCUSDT' },
        timeout: 15_000,
      }),
    );
  });

  it.each([
    ['BTCUSDT.P', 'linear', 'BTCUSDT'],
    ['!BTC.P', 'linear', 'BTCUSDT'],
    ['BYBIT:BTCUSD.P', 'inverse', 'BTCUSD'],
    ['INVERSE:BTCUSD', 'inverse', 'BTCUSD'],
    ['BTC/USDT', 'spot', 'BTCUSDT'],
  ])(
    'resolves %s in %s without substituting a spot contract',
    async (ticker, category, symbol) => {
      get.mockResolvedValue(metadata(symbol, category));
      const resolved = await service.resolve(ticker);
      expect(resolved).toMatchObject({
        uid: `${category}:${symbol}`,
        market: category,
        ticker: symbol,
        currency: symbol.endsWith('USD') ? 'USD' : 'USDT',
      });
      expect(get.mock.calls[0][1].params).toEqual({ category, symbol });
    },
  );

  it('supports bare assets ending in quote names through exact metadata lookup', async () => {
    get.mockResolvedValueOnce(reply({ category: 'spot', list: [] }));
    get.mockResolvedValueOnce(metadata('WBTCUSDT'));
    expect(await service.resolve('WBTC')).toMatchObject({ ticker: 'WBTCUSDT' });
    expect(get.mock.calls.map((call) => call[1].params.symbol)).toEqual([
      'WBTC',
      'WBTCUSDT',
    ]);
  });

  it('coalesces concurrent metadata lookups and expires the cache', async () => {
    get.mockResolvedValue(metadata());
    const results = await Promise.all([
      service.resolve('BTC'),
      service.resolve('!BTC'),
    ]);
    expect(results).toEqual([instrument, instrument]);
    expect(get).toHaveBeenCalledTimes(1);
    jest.spyOn(Date, 'now').mockReturnValue(NOW + 3_600_001);
    await service.resolve('BTC');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('returns null for unavailable instruments and rejects malformed metadata', async () => {
    get.mockResolvedValue(
      metadata('BTCUSDT', 'spot', { status: 'PendingOpen' }),
    );
    expect(await service.resolve('BTC')).toBeNull();
    get.mockResolvedValue(
      metadata('ETHUSDT', 'spot', { priceFilter: { tickSize: '' } }),
    );
    await expect(service.resolve('ETH')).rejects.toThrow(
      'invalid instrument metadata',
    );
  });

  it('returns null for an invalid-symbol API response but propagates rate limits', async () => {
    get.mockResolvedValue(
      reply({}, { retCode: 10001, retMsg: 'symbol invalid' }),
    );
    expect(await service.resolve('NOCOIN')).toBeNull();
    get.mockResolvedValue(
      reply({}, { retCode: 10006, retMsg: 'Too many visits' }),
    );
    await expect(service.resolve('BTC')).rejects.toThrow('code 10006');
  });

  it('does not send invalid input to the API', async () => {
    expect(await service.resolve('!BTC?api_key=secret')).toBeNull();
    expect(await service.resolve('')).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it.each<[ChartTimeframe, string]>([
    ['5m', '5'],
    ['15m', '15'],
    ['30m', '30'],
    ['1h', '60'],
    ['4h', '240'],
    ['1d', 'D'],
  ])('requests the native %s interval %s', async (timeframe, interval) => {
    get.mockResolvedValue(klines([]));
    expect(await service.candles(instrument, timeframe)).toEqual([]);
    expect(get).toHaveBeenCalledWith(
      'https://api.bybit.com/v5/market/kline',
      expect.objectContaining({
        params: {
          category: 'spot',
          symbol: 'BTCUSDT',
          interval,
          limit: 1000,
          end: NOW,
        },
      }),
    );
  });

  it('normalizes reverse pages to Unix seconds, deduplicates and skips invalid OHLCV', async () => {
    const badOhlc = [String(NOW - 900_000), '100', '99', '90', '105', '12.5'];
    const badVolume = [
      String(NOW - 1_200_000),
      '100',
      '110',
      '90',
      '105',
      '-1',
    ];
    get.mockResolvedValueOnce(
      klines([
        bar(NOW),
        bar(NOW - 300_000),
        bar(NOW),
        badOhlc,
        badVolume,
        ['bad', 'NaN'],
      ]),
    );
    get.mockResolvedValueOnce(klines([bar(NOW - 600_000)]));
    get.mockResolvedValueOnce(klines([]));
    const candles = await service.candles(instrument, '5m');
    expect(candles).toEqual([
      {
        time: (NOW - 600_000) / 1000,
        open: 100,
        high: 110,
        low: 90,
        close: 105,
        volume: 12.5,
      },
      {
        time: (NOW - 300_000) / 1000,
        open: 100,
        high: 110,
        low: 90,
        close: 105,
        volume: 12.5,
      },
      {
        time: NOW / 1000,
        open: 100,
        high: 110,
        low: 90,
        close: 105,
        volume: 12.5,
      },
    ]);
    expect(get.mock.calls[1][1].params.end).toBe(NOW - 300_000 - 1);
  });

  it('pages backward and keeps the newest 1280 real bars for long moving averages', async () => {
    get.mockResolvedValueOnce(
      klines(
        Array.from({ length: 1000 }, (_, index) => bar(NOW - index * 300_000)),
      ),
    );
    get.mockResolvedValueOnce(
      klines(
        Array.from({ length: 1000 }, (_, index) =>
          bar(NOW - (1000 + index) * 300_000),
        ),
      ),
    );
    const candles = await service.candles(instrument, '5m');
    expect(candles).toHaveLength(1280);
    expect(candles[0].time).toBe((NOW - 1279 * 300_000) / 1000);
    expect(candles[1279].time).toBe(NOW / 1000);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1][1].params.end).toBe(NOW - 999 * 300_000 - 1);
  });

  it('bounds sparse history to eight pages and never fabricates missing bars', async () => {
    get.mockImplementation(
      async (_url, config) =>
        klines([
          bar(Math.floor(Number(config.params.end) / 1000) * 1000 - 300_000),
        ]) as never,
    );
    expect(await service.candles(instrument, '5m')).toHaveLength(8);
    expect(get).toHaveBeenCalledTimes(8);
  });

  it('rejects fundamentally invalid candle data and mismatched markets', async () => {
    get.mockResolvedValueOnce(klines([['bad']]));
    await expect(service.candles(instrument, '5m')).rejects.toThrow(
      'no valid candles',
    );
    get.mockResolvedValueOnce(klines([bar()], 'linear'));
    await expect(service.candles(instrument, '5m')).rejects.toThrow(
      'invalid market response',
    );
    get.mockResolvedValueOnce(klines([bar()], 'spot', 'ETHUSDT'));
    await expect(service.candles(instrument, '5m')).rejects.toThrow(
      'symbol mismatch',
    );
  });

  it('returns the last trade and server time without mislabeling rolling 24h price as session close', async () => {
    get.mockResolvedValue(
      reply({
        category: 'spot',
        list: [{ symbol: 'BTCUSDT', lastPrice: '105.25', prevPrice24h: '99' }],
      }),
    );
    expect(await service.quote(instrument)).toEqual({
      price: 105.25,
      time: NOW / 1000,
    });
    expect(get.mock.calls[0][0]).toBe(
      'https://api.bybit.com/v5/market/tickers',
    );
  });

  it('rejects invalid quote prices and missing server timestamps', async () => {
    get.mockResolvedValueOnce(
      reply({
        category: 'spot',
        list: [{ symbol: 'BTCUSDT', lastPrice: 'NaN' }],
      }),
    );
    await expect(service.quote(instrument)).rejects.toThrow('invalid quote');
    get.mockResolvedValueOnce(
      reply(
        { category: 'spot', list: [{ symbol: 'BTCUSDT', lastPrice: '100' }] },
        { time: undefined },
      ),
    );
    await expect(service.quote(instrument)).rejects.toThrow('invalid quote');
  });

  it.each([
    ['0.0125', 1.25],
    ['-0.01', -1],
    ['0', 0],
  ])(
    'converts the rolling 24h change ratio %s to percent %s',
    async (ratio, percent) => {
      get.mockResolvedValue(
        reply({
          category: 'spot',
          list: [
            { symbol: 'BTCUSDT', lastPrice: '105.25', price24hPcnt: ratio },
          ],
        }),
      );
      expect(await service.quote(instrument)).toEqual({
        price: 105.25,
        time: NOW / 1000,
        changePercent24h: percent,
      });
    },
  );

  it.each([undefined, '', 'NaN', 'Infinity', '1e308'])(
    'omits invalid or overflowing change ratios (%s)',
    async (ratio) => {
      get.mockResolvedValue(
        reply({
          category: 'spot',
          list: [
            { symbol: 'BTCUSDT', lastPrice: '105.25', price24hPcnt: ratio },
          ],
        }),
      );
      expect(await service.quote(instrument)).toEqual({
        price: 105.25,
        time: NOW / 1000,
      });
    },
  );

  it('sanitizes transport errors and allows the queue to recover after failure', async () => {
    get.mockRejectedValueOnce({
      response: { status: 403 },
      config: { secret: 'DO-NOT-LEAK' },
    });
    await expect(service.resolve('BTC')).rejects.toThrow(
      /^Bybit HTTP request failed \(status 403\)$/,
    );
    get.mockResolvedValue(metadata());
    expect(await service.resolve('BTC')).toEqual(instrument);
  });

  it('rejects malformed envelopes instead of accepting a success-shaped response', async () => {
    get.mockResolvedValue({ data: { result: { category: 'spot', list: [] } } });
    await expect(service.resolve('BTC')).rejects.toThrow(
      'invalid API response',
    );
  });
});
