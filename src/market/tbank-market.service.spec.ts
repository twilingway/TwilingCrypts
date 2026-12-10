import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import * as fs from 'fs';
import { Agent, globalAgent } from 'https';
import { rootCertificates } from 'tls';
import { CHART_TIMEFRAMES, MarketInstrument } from '../charts/chart.types';
import { TBankMarketService } from './tbank-market.service';

jest.mock('axios');

const post = axios.post as jest.MockedFunction<typeof axios.post>;
const NOW = Date.parse('2026-12-10T12:00:00Z');
const DAY = 86_400_000;
const instrument: MarketInstrument = {
  provider: 'tbank',
  market: 'share',
  uid: 'sber-uid',
  ticker: 'SBER',
  name: 'Sberbank',
  currency: 'RUB',
  minPriceIncrement: 0.01,
};
const metadata = {
  uid: instrument.uid,
  ticker: 'SBER',
  name: 'Sberbank',
  classCode: 'TQBR',
  instrumentType: 'share',
};
const full = {
  ...metadata,
  currency: 'rub',
  minPriceIncrement: { units: '0', nano: 10000000 },
};
const q = (units: number) => ({ units: String(units), nano: 0 });
const bar = (ms: number) => ({
  time: new Date(ms).toISOString(),
  open: q(100),
  high: q(102),
  low: q(99),
  close: q(101),
  volume: '12',
});

interface CandleRequest {
  from: string;
  to: string;
  limit: number;
}

function candleRequest(value: unknown): CandleRequest {
  if (!value || typeof value !== 'object')
    throw new Error('Expected a candle request body');
  const body = value as Record<string, unknown>;
  if (
    typeof body.from !== 'string' ||
    typeof body.to !== 'string' ||
    typeof body.limit !== 'number'
  )
    throw new Error('Expected candle request range and limit');
  return { from: body.from, to: body.to, limit: body.limit };
}

function candleCall(index: number): CandleRequest {
  return candleRequest(post.mock.calls[index][1]);
}

function create(
  token = 'unit-test-token',
  caFile?: string,
): TBankMarketService {
  return new TBankMarketService({
    get: (name: string) => {
      if (name === 'TBANK_TOKEN') return token;
      if (name === 'TBANK_CA_FILE') return caFile;
      return undefined;
    },
  } as unknown as ConfigService);
}

async function finish<T>(promise: Promise<T>): Promise<T> {
  await jest.runAllTimersAsync();
  return promise;
}

describe('TBankMarketService', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    post.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('uses the default trusted roots when no additional CA is configured', async () => {
    post.mockResolvedValueOnce({ data: { instruments: [] } });
    await finish(create().resolve('SBER'));
    expect(post.mock.calls[0][2]?.httpsAgent).toBeUndefined();
  });

  it('adds an optional CA only to the TBank agent and keeps certificate verification enabled', async () => {
    const originalGlobalCa = globalAgent.options.ca;
    const originalGlobalVerification = globalAgent.options.rejectUnauthorized;
    const pem = rootCertificates[0];
    const read = jest.spyOn(fs, 'readFileSync').mockReturnValueOnce(pem);
    let service: TBankMarketService;
    try {
      service = create('unit-test-token', '/test/tbank-root.pem');
      expect(read).toHaveBeenCalledWith('/test/tbank-root.pem', 'utf8');
    } finally {
      read.mockRestore();
    }
    post.mockResolvedValueOnce({ data: { instruments: [] } });
    await finish(service.resolve('SBER'));
    const agent = post.mock.calls[0][2]?.httpsAgent as Agent;
    expect(agent).toBeInstanceOf(Agent);
    expect(agent).not.toBe(globalAgent);
    expect(agent.options.ca).toEqual([...rootCertificates, pem]);
    expect(agent.options.rejectUnauthorized).toBe(true);
    expect(globalAgent.options.ca).toBe(originalGlobalCa);
    expect(globalAgent.options.rejectUnauthorized).toBe(
      originalGlobalVerification,
    );
    agent.destroy();
  });

  it('reports an unreadable CA path without retaining filesystem details', () => {
    const read = jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw new Error(
        'ENOENT: private configuration path /private/tbank-root.pem',
      );
    });
    let failure: unknown;
    try {
      create('unit-test-token', '/private/tbank-root.pem');
    } catch (error) {
      failure = error;
    } finally {
      read.mockRestore();
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      'TBank CA configuration is invalid',
    );
    expect((failure as Error).stack).not.toContain('/private/tbank-root.pem');
    expect(failure).not.toHaveProperty('cause');
    expect(post).not.toHaveBeenCalled();
  });

  it('disables discovery and rejects data requests without a token', async () => {
    const service = create('   ');
    expect(service.enabled).toBe(false);
    await expect(service.resolve('SBER')).resolves.toBeNull();
    await expect(service.candles(instrument, '5m')).rejects.toThrow(
      'TBANK_TOKEN is not configured',
    );
    await expect(service.quote(instrument)).rejects.toThrow(
      'TBANK_TOKEN is not configured',
    );
    expect(post).not.toHaveBeenCalled();
  });

  it('selects the exact MOEX TQBR share and hydrates its native increment', async () => {
    post
      .mockResolvedValueOnce({
        data: {
          instruments: [
            { ...full, uid: 'partial', ticker: 'SBERP' },
            { ...full, uid: 'other-board', classCode: 'TQOB' },
            { ...full, uid: 'foreign', classCode: 'SPBXM' },
            metadata,
          ],
        },
      })
      .mockResolvedValueOnce({ data: { instrument: full } });
    await expect(finish(create().resolve('sber'))).resolves.toEqual(instrument);
    expect(post.mock.calls[0][1]).toEqual({ query: 'SBER' });
    expect(post.mock.calls[1][0]).toMatch(
      /InstrumentsService\/GetInstrumentBy$/,
    );
    expect(post.mock.calls[1][1]).toEqual({
      idType: 'INSTRUMENT_ID_TYPE_UID',
      id: instrument.uid,
    });
    expect(post.mock.calls[0][2]).toMatchObject({
      timeout: 15000,
      maxRedirects: 0,
      headers: { Authorization: 'Bearer unit-test-token' },
    });
  });

  it('does not resolve partial tickers or choose arbitrarily between boards', async () => {
    post.mockResolvedValueOnce({
      data: { instruments: [{ ...full, ticker: 'SBERP' }] },
    });
    const service = create();
    await expect(finish(service.resolve('SBER'))).resolves.toBeNull();
    const choices = [
      { ...full, uid: 'a', classCode: 'TQTF' },
      { ...full, uid: 'b', classCode: 'TQTD' },
    ];
    post.mockResolvedValue({ data: { instruments: choices } });
    await expect(finish(service.resolve('SBER'))).resolves.toBeNull();
    await expect(finish(service.resolve('SBER@TQTD'))).resolves.toMatchObject({
      uid: 'b',
    });
  });

  it('searches names and aliases, offers supported MOEX boards and prioritizes the exact share', async () => {
    post.mockResolvedValue({
      data: {
        instruments: [
          {
            ...metadata,
            ticker: 'VBZ6',
            instrumentType: 'future',
            classCode: 'SPBFUT',
          },
          { ...metadata, ticker: 'VTBR', name: 'Банк ВТБ' },
          { ...metadata, ticker: 'VTBR', classCode: 'TQTD' },
          { ...metadata, ticker: 'FOREIGN', classCode: 'SPBXM' },
          { ...metadata, ticker: '<bad>' },
        ],
      },
    });
    const service = create();
    const result = await finish(service.search('ВТБ'));
    expect(post.mock.calls[0][1]).toEqual({ query: 'VTBR' });
    expect(result.map((item) => item.ticker)).toEqual(['VTBR', 'VBZ6']);
    expect(result[0]).toMatchObject({
      provider: 'tbank',
      market: 'share',
      name: 'Банк ВТБ',
    });
    await finish(service.search('Банк ВТБ'));
    expect(post.mock.calls[1][1]).toEqual({ query: 'БАНК ВТБ' });
  });

  it('limits search results and rejects malformed or oversized queries before calling the API', async () => {
    const service = create();
    expect(await service.search('<script>')).toEqual([]);
    expect(await service.search('A'.repeat(65))).toEqual([]);
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValue({
      data: {
        instruments: Array.from({ length: 30 }, (_, index) => ({
          ...metadata,
          ticker: `TEST${index}`,
        })),
      },
    });
    expect(await finish(service.search('TEST'))).toHaveLength(10);
  });

  it.each([
    ['futures', 'future', 'SPBFUT'],
    ['etf', 'etf', 'TQTF'],
  ])(
    'supports native %s metadata',
    async (instrumentType, expected, classCode) => {
      post.mockResolvedValueOnce({
        data: { instruments: [{ ...full, instrumentType, classCode }] },
      });
      await expect(finish(create().resolve('SBER'))).resolves.toMatchObject({
        market: expected,
      });
    },
  );

  it('uses ShareBy when generic metadata omits the native increment', async () => {
    post
      .mockResolvedValueOnce({ data: { instruments: [metadata] } })
      .mockResolvedValueOnce({ data: { instrument: { currency: 'rub' } } })
      .mockResolvedValueOnce({ data: { instrument: full } });
    await expect(finish(create().resolve('SBER'))).resolves.toEqual(instrument);
    expect(post.mock.calls[2][0]).toMatch(/InstrumentsService\/ShareBy$/);
  });

  it('prefers the current TQBR fund over its old TQTF listing and includes it in search', async () => {
    const current = {
      ...full,
      ticker: 'SBMX',
      instrumentType: 'etf',
      classCode: 'TQBR',
      uid: 'current-fund',
    };
    const old = { ...current, classCode: 'TQTF', uid: 'old-fund' };
    post.mockResolvedValue({ data: { instruments: [old, current] } });
    const service = create();
    await expect(finish(service.resolve('SBMX'))).resolves.toMatchObject({
      uid: 'current-fund',
      market: 'etf',
    });
    await expect(finish(service.resolve('SBMX@TQTF'))).resolves.toMatchObject({
      uid: 'old-fund',
    });
    expect(await finish(service.search('SBMX'))).toHaveLength(1);
    post.mockResolvedValue({ data: { instruments: [current] } });
    expect(await finish(service.search('SBMX'))).toHaveLength(1);
  });

  it.each(CHART_TIMEFRAMES)(
    'paginates $key backwards within its native range and cap until 1280 real bars',
    async ({ key, seconds }) => {
      const limits = {
        '5m': [7, 2400],
        '15m': [21, 2400],
        '30m': [21, 1200],
        '1h': [90, 2400],
        '4h': [90, 700],
        '1d': [2192, 2400],
      };
      const [days, cap] = limits[key];
      post.mockImplementation(async (_url, body) => {
        const request = candleRequest(body);
        const from = Date.parse(request.from);
        const to = Date.parse(request.to);
        expect(to - from).toBeLessThanOrEqual(days * DAY);
        expect(request.limit).toBe(cap);
        // Sparse exchange hours force at least five backwards windows.
        return {
          data: {
            candles: Array.from({ length: 300 }, (_, index) =>
              bar(to - index * seconds * 1000),
            ).reverse(),
          },
        };
      });
      const result = await finish(create().candles(instrument, key));
      expect(result).toHaveLength(1500);
      expect(post).toHaveBeenCalledTimes(5);
      expect(result[result.length - 1]?.time).toBe(NOW / 1000);
      expect(result[0].time).toBeLessThan(result[1].time);
      for (let index = 1; index < post.mock.calls.length; index++) {
        expect(candleCall(index).to).toBe(candleCall(index - 1).from);
      }
    },
  );

  it('deduplicates shared boundaries and does not invent missing bars', async () => {
    const boundary = NOW - 7 * DAY;
    post
      .mockResolvedValueOnce({
        data: { candles: [bar(NOW), bar(boundary), bar(NOW)] },
      })
      .mockResolvedValueOnce({ data: { candles: [bar(boundary)] } })
      .mockResolvedValue({ data: { candles: [] } });
    const result = await finish(create().candles(instrument, '5m'));
    expect(result.map((item) => item.time)).toEqual([
      boundary / 1000,
      NOW / 1000,
    ]);
    expect(post.mock.calls.length).toBeLessThanOrEqual(32);
  });

  it('retries the latest half when a server page reaches its limit', async () => {
    post
      .mockResolvedValueOnce({
        data: {
          candles: Array.from({ length: 700 }, () => bar(NOW - 90 * DAY)),
        },
      })
      .mockResolvedValueOnce({ data: { candles: [bar(NOW)] } })
      .mockResolvedValue({ data: { candles: [] } });
    const result = await finish(create().candles(instrument, '4h'));
    expect(candleCall(1).to).toBe(candleCall(0).to);
    expect(Date.parse(candleCall(1).from)).toBe(NOW - 45 * DAY);
    expect(result).toEqual([
      {
        time: NOW / 1000,
        open: 100,
        high: 102,
        low: 99,
        close: 101,
        volume: 12,
      },
    ]);
  });

  it('stops at a known listing boundary and returns the available short history', async () => {
    post
      .mockResolvedValueOnce({
        data: {
          instruments: [
            { ...full, first1minCandleDate: new Date(NOW - DAY).toISOString() },
          ],
        },
      })
      .mockResolvedValueOnce({ data: { candles: [bar(NOW)] } });
    const service = create();
    const resolved = await finish(service.resolve('SBER'));
    expect(await finish(service.candles(resolved, '5m'))).toHaveLength(1);
    expect(post).toHaveBeenCalledTimes(2);
    expect(candleCall(1).from).toBe(new Date(NOW - DAY).toISOString());
  });

  it('rejects malformed OHLC/volume and out-of-range bars', async () => {
    post
      .mockResolvedValueOnce({
        data: {
          candles: [
            { ...bar(NOW), open: { units: '', nano: 0 } },
            { ...bar(NOW), close: { units: '100', nano: 1000000000 } },
            { ...bar(NOW), low: q(200) },
            { ...bar(NOW), volume: 'Infinity' },
            bar(NOW + DAY),
            bar(NOW - 8 * DAY),
            bar(NOW),
          ],
        },
      })
      .mockResolvedValue({ data: { candles: [] } });
    expect(await finish(create().candles(instrument, '5m'))).toHaveLength(1);
  });

  it('returns real last price and prior close with Unix seconds', async () => {
    post
      .mockResolvedValueOnce({
        data: {
          lastPrices: [
            {
              instrumentUid: 'unrelated',
              price: q(1),
              time: new Date(NOW).toISOString(),
            },
            {
              instrumentUid: instrument.uid,
              price: q(101),
              time: new Date(NOW).toISOString(),
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: {
          closePrices: [
            {
              instrumentUid: instrument.uid,
              price: q(99),
              time: new Date(NOW - DAY).toISOString(),
            },
          ],
        },
      });
    await expect(finish(create().quote(instrument))).resolves.toEqual({
      price: 101,
      time: NOW / 1000,
      previousClose: 99,
    });
  });

  it('keeps a valid last price when close data fails', async () => {
    post
      .mockResolvedValueOnce({
        data: {
          lastPrices: [
            {
              instrumentUid: instrument.uid,
              price: q(101),
              time: new Date(NOW).toISOString(),
            },
          ],
        },
      })
      .mockRejectedValueOnce(new Error('private upstream details'));
    await expect(finish(create().quote(instrument))).resolves.toEqual({
      price: 101,
      time: NOW / 1000,
    });
  });

  it('fetches multiple current quotes and previous closes in two batched requests', async () => {
    const second = { ...instrument, uid: 'vtbr-uid', ticker: 'VTBR' };
    post
      .mockResolvedValueOnce({
        data: {
          lastPrices: [
            {
              instrumentUid: instrument.uid,
              price: q(110),
              time: new Date(NOW).toISOString(),
            },
            {
              instrumentUid: second.uid,
              price: q(55),
              time: new Date(NOW).toISOString(),
            },
            {
              instrumentUid: 'unrequested',
              price: q(999),
              time: new Date(NOW).toISOString(),
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: {
          closePrices: [
            {
              instrumentUid: second.uid,
              price: q(50),
              time: new Date(NOW - DAY).toISOString(),
            },
            {
              instrumentUid: instrument.uid,
              price: q(100),
              time: new Date(NOW - DAY).toISOString(),
            },
          ],
        },
      });
    const quotes = await finish(
      create().quoteMany([instrument, second, instrument]),
    );
    expect(quotes.size).toBe(2);
    expect(quotes.get(second.uid)).toMatchObject({
      price: 55,
      previousClose: 50,
    });
    expect(quotes.get(instrument.uid)).toMatchObject({
      price: 110,
      previousClose: 100,
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0][1]).toEqual({
      instrumentId: [instrument.uid, second.uid],
      lastPriceType: 'LAST_PRICE_EXCHANGE',
    });
    expect(post.mock.calls[1][1]).toEqual({
      instruments: [
        { instrumentId: instrument.uid },
        { instrumentId: second.uid },
      ],
    });
  });

  it.each([
    { units: '', nano: 0 },
    { units: '1', nano: -1 },
    { units: 'NaN', nano: 0 },
    { units: '1', nano: 1e9 },
    { units: {}, nano: 0 },
  ])(
    'does not replace malformed quotations with fabricated prices: %j',
    async (price) => {
      post.mockResolvedValueOnce({
        data: {
          lastPrices: [
            {
              instrumentUid: instrument.uid,
              price,
              time: new Date(NOW).toISOString(),
            },
          ],
        },
      });
      // Install the rejection handler before fake timers drain promise callbacks.
      await finish(
        expect(create().quote(instrument)).rejects.toThrow(
          'last price is unavailable',
        ),
      );
      expect(post).toHaveBeenCalledTimes(1);
    },
  );

  it('serializes every method with 220ms spacing and survives a sanitized failure', async () => {
    const starts: number[] = [];
    post.mockImplementation(async (_url, body) => {
      starts.push(Date.now());
      if (
        body !== null &&
        typeof body === 'object' &&
        'query' in body &&
        body.query === 'FAIL'
      )
        throw {
          response: { status: 401, data: 'unit-test-token' },
          config: { headers: { Authorization: 'Bearer unit-test-token' } },
          message: 'unit-test-token',
        };
      return { data: { instruments: [] } };
    });
    const service = create();
    const failure = service.resolve('FAIL').catch((error: Error) => error);
    const success = service.resolve('SBER');
    const [error, resolved] = await finish(Promise.all([failure, success]));
    expect(resolved).toBeNull();
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'TBank market data request failed (HTTP 401)',
    );
    expect(JSON.stringify(error)).not.toContain('unit-test-token');
    expect((error as Error).stack).not.toContain('unit-test-token');
    expect(error).not.toHaveProperty('config');
    expect(error).not.toHaveProperty('cause');
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(220);
  });
});
