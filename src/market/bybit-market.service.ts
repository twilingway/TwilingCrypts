import { Injectable } from '@nestjs/common';
import axios from 'axios';
import {
  ChartTimeframe,
  MarketCandle,
  MarketInstrument,
  MarketQuote,
} from '../charts/chart.types';

type Category = 'spot' | 'linear' | 'inverse';
type RecordValue = Record<string, unknown>;

const INTERVALS: Record<ChartTimeframe, string> = {
  '5m': '5',
  '15m': '15',
  '30m': '30',
  '1h': '60',
  '4h': '240',
  '1d': 'D',
};
const CACHE_TTL = 60 * 60 * 1000;
const CACHE_LIMIT = 512;
const CANDLE_TARGET = 1280;
const PAGE_LIMIT = 1000;

function record(value: unknown): RecordValue | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : null;
}

function decimal(value: unknown): number | null {
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    (typeof value === 'string' && !value.trim())
  ) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function timestamp(value: unknown): number | null {
  const parsed = decimal(value);
  return parsed !== null && Number.isSafeInteger(parsed) && parsed >= 1000
    ? parsed
    : null;
}

class BybitApiError extends Error {
  constructor(readonly code: number, readonly invalidSymbol: boolean) {
    super(`Bybit API rejected the request (code ${code})`);
  }
}

@Injectable()
export class BybitMarketService {
  private readonly instruments = new Map<
    string,
    { expires: number; instrument: MarketInstrument | null }
  >();
  private readonly resolving = new Map<
    string,
    Promise<MarketInstrument | null>
  >();
  // All callers share a queue, including the six chart timeframe requests.
  private queue: Promise<void> = Promise.resolve();

  async resolve(ticker: string): Promise<MarketInstrument | null> {
    const request = this.parseTicker(ticker);
    if (!request) return null;
    const key = `${request.category}:${request.symbol}`;
    const cached = this.instruments.get(key);
    if (cached && cached.expires > Date.now()) {
      return cached.instrument ? { ...cached.instrument } : null;
    }
    const pending = this.resolving.get(key);
    if (pending) {
      const instrument = await pending;
      return instrument ? { ...instrument } : null;
    }
    const lookup = (async () => {
      const instrument = await this.lookup(request.category, request.symbol);
      return (
        instrument ||
        (request.alternative
          ? this.lookup(request.category, request.alternative)
          : null)
      );
    })();
    this.resolving.set(key, lookup);
    try {
      const instrument = await lookup;
      this.instruments.delete(key);
      if (this.instruments.size >= CACHE_LIMIT) {
        this.instruments.delete(this.instruments.keys().next().value);
      }
      this.instruments.set(key, {
        expires: Date.now() + (instrument ? CACHE_TTL : 60_000),
        instrument,
      });
      return instrument ? { ...instrument } : null;
    } finally {
      this.resolving.delete(key);
    }
  }

  async candles(
    instrument: MarketInstrument,
    timeframe: ChartTimeframe,
  ): Promise<MarketCandle[]> {
    const category = this.category(instrument);
    const interval = INTERVALS[timeframe];
    if (!interval) throw new Error('Unsupported Bybit chart timeframe');
    const candles = new Map<number, MarketCandle>();
    let end = Date.now();
    for (let page = 0; page < 8 && candles.size < CANDLE_TARGET; page++) {
      const response = await this.get('/v5/market/kline', {
        category,
        symbol: instrument.ticker,
        interval,
        limit: PAGE_LIMIT,
        end,
      });
      const result = this.result(response, category);
      if (result.symbol !== instrument.ticker) {
        throw new Error('Bybit candle symbol mismatch');
      }
      const rows = result.list as unknown[];
      if (!rows.length) break;
      let oldest = Infinity;
      let valid = 0;
      for (const row of rows) {
        const candle = this.candle(row);
        if (!candle || candle.time * 1000 > end) continue;
        valid++;
        oldest = Math.min(oldest, candle.time * 1000);
        if (!candles.has(candle.time)) candles.set(candle.time, candle);
      }
      if (!valid) {
        throw new Error('Bybit returned no valid candles in a nonempty page');
      }
      end = oldest - 1;
    }
    return [...candles.values()]
      .sort((left, right) => left.time - right.time)
      .slice(-CANDLE_TARGET);
  }

  async quote(instrument: MarketInstrument): Promise<MarketQuote> {
    const category = this.category(instrument);
    const response = await this.get('/v5/market/tickers', {
      category,
      symbol: instrument.ticker,
    });
    const result = this.result(response, category);
    const raw = (result.list as unknown[])
      .map(record)
      .find((item) => item?.symbol === instrument.ticker);
    const price = decimal(raw?.lastPrice);
    const time = timestamp(response.time);
    if (price === null || price <= 0 || time === null) {
      throw new Error('Bybit returned an invalid quote');
    }
    // prevPrice24h is a rolling comparison, not the previous session close.
    const changeRatio = decimal(raw?.price24hPcnt);
    const changePercent24h = changeRatio === null ? null : changeRatio * 100;
    return {
      price,
      time: Math.floor(time / 1000),
      ...(changePercent24h !== null && Number.isFinite(changePercent24h)
        ? { changePercent24h }
        : {}),
    };
  }

  private parseTicker(
    ticker: string,
  ): { category: Category; symbol: string; alternative?: string } | null {
    if (typeof ticker !== 'string') return null;
    let symbol = ticker.trim().toUpperCase().replace(/^!/, '');
    symbol = symbol.replace(/^BYBIT:/, '');
    let category: Category = 'spot';
    const prefix = /^(SPOT|LINEAR|INVERSE):/.exec(symbol);
    if (prefix) {
      category = prefix[1].toLowerCase() as Category;
      symbol = symbol.slice(prefix[0].length);
    }
    if (symbol.endsWith('.P')) {
      symbol = symbol.slice(0, -2);
      category = symbol.endsWith('USD') ? 'inverse' : 'linear';
    }
    symbol = symbol.replace('/', '');
    if (!/^[A-Z0-9][A-Z0-9_-]{0,59}$/.test(symbol)) return null;
    // A bare coin means its USDT pair; explicit pairs keep their quote currency.
    const isQuote = /^(USDT|USDC|USD|BTC|ETH|EURC|EUR|DAI|BRL|TRY|PLN)$/.test(
      symbol,
    );
    const hasQuote = /(USDT|USDC|USD|BTC|ETH|EURC|EUR|DAI|BRL|TRY|PLN)$/.test(
      symbol,
    );
    if (!hasQuote || isQuote) {
      return { category, symbol: `${symbol}USDT`, alternative: symbol };
    }
    // WBTC, for example, is a bare asset despite ending in a quote coin name.
    return { category, symbol, alternative: `${symbol}USDT` };
  }

  private async lookup(
    category: Category,
    symbol: string,
  ): Promise<MarketInstrument | null> {
    let response: RecordValue;
    try {
      response = await this.get('/v5/market/instruments-info', {
        category,
        symbol,
      });
    } catch (error) {
      if (error instanceof BybitApiError && error.invalidSymbol) return null;
      throw error;
    }
    const result = this.result(response, category);
    const raw = (result.list as unknown[])
      .map(record)
      .find((item) => item?.symbol === symbol);
    if (!raw || raw.status !== 'Trading') return null;
    const tickSize = decimal(record(raw.priceFilter)?.tickSize);
    if (
      typeof raw.baseCoin !== 'string' ||
      !raw.baseCoin ||
      typeof raw.quoteCoin !== 'string' ||
      !raw.quoteCoin ||
      tickSize === null ||
      tickSize <= 0
    ) {
      throw new Error('Bybit returned invalid instrument metadata');
    }
    return {
      provider: 'bybit',
      market: category,
      uid: `${category}:${symbol}`,
      ticker: symbol,
      name:
        typeof raw.fullName === 'string' && raw.fullName.trim()
          ? raw.fullName.trim()
          : `${raw.baseCoin}/${raw.quoteCoin}`,
      currency: raw.quoteCoin,
      minPriceIncrement: tickSize,
    };
  }

  private category(instrument: MarketInstrument): Category {
    if (
      instrument.provider !== 'bybit' ||
      !['spot', 'linear', 'inverse'].includes(instrument.market) ||
      !/^[A-Z0-9][A-Z0-9_-]{0,63}$/.test(instrument.ticker)
    ) {
      throw new Error('Invalid Bybit instrument');
    }
    return instrument.market as Category;
  }

  private candle(value: unknown): MarketCandle | null {
    if (!Array.isArray(value) || value.length < 6) return null;
    const time = timestamp(value[0]);
    const prices = value.slice(1, 5).map(decimal);
    const [open, high, low, close] = prices;
    const volume = decimal(value[5]);
    if (
      time === null ||
      time % 1000 !== 0 ||
      prices.some((price) => price === null || price <= 0) ||
      volume === null ||
      volume < 0 ||
      high < Math.max(open, close) ||
      low > Math.min(open, close) ||
      high < low
    ) {
      return null;
    }
    return { time: time / 1000, open, high, low, close, volume };
  }

  private result(response: RecordValue, category: Category): RecordValue {
    const result = record(response.result);
    if (result?.category !== category || !Array.isArray(result.list)) {
      throw new Error('Bybit returned an invalid market response');
    }
    return result;
  }

  private get(
    path: string,
    params: Record<string, string | number>,
  ): Promise<RecordValue> {
    const request = this.queue.then(async () => {
      let raw: unknown;
      try {
        const response = await axios.get(`https://api.bybit.com${path}`, {
          params,
          timeout: 15_000,
          maxRedirects: 0,
        });
        raw = response.data;
      } catch (error) {
        // Never propagate an Axios error/config into bot logs or user messages.
        const status = record(record(error)?.response)?.status;
        throw new Error(
          typeof status === 'number'
            ? `Bybit HTTP request failed (status ${status})`
            : 'Bybit public market request failed or timed out',
        );
      }
      const data = record(raw);
      if (!data || !Number.isInteger(data.retCode)) {
        throw new Error('Bybit returned an invalid API response');
      }
      if (data.retCode !== 0) {
        const invalidSymbol =
          data.retCode === 10001 &&
          typeof data.retMsg === 'string' &&
          /(?:symbol.*(?:invalid|not\s+(?:found|exist))|invalid\s+symbol)/i.test(
            data.retMsg,
          );
        throw new BybitApiError(data.retCode as number, invalidSymbol);
      }
      return data;
    });
    this.queue = request.then(
      () => undefined,
      () => undefined,
    );
    return request;
  }
}
