import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { readFileSync } from 'fs';
import { Agent } from 'https';
import { rootCertificates } from 'tls';
import {
  InstrumentSearchResult,
  normalizeInstrumentQuery,
  validInstrumentQuery,
} from './instrument-search';
import {
  ChartTimeframe,
  MarketCandle,
  MarketInstrument,
  MarketQuote,
} from '../charts/chart.types';

const BASE =
  'https://invest-public-api.tbank.ru/rest/tinkoff.public.invest.api.contract.v1.';
const DAY = 86_400_000;
const TARGET_BARS = 1280;
const MAX_REQUESTS = 32;
const HISTORY_FLOOR = Date.UTC(2000, 0, 1);
const INTERVALS: Record<
  ChartTimeframe,
  { interval: string; days: number; limit: number }
> = {
  '5m': { interval: 'CANDLE_INTERVAL_5_MIN', days: 7, limit: 2400 },
  '15m': { interval: 'CANDLE_INTERVAL_15_MIN', days: 21, limit: 2400 },
  '30m': { interval: 'CANDLE_INTERVAL_30_MIN', days: 21, limit: 1200 },
  '1h': { interval: 'CANDLE_INTERVAL_HOUR', days: 90, limit: 2400 },
  '4h': { interval: 'CANDLE_INTERVAL_4_HOUR', days: 90, limit: 700 },
  // Five years is below both the six-year range and 2400-candle cap.
  '1d': { interval: 'CANDLE_INTERVAL_DAY', days: 1825, limit: 2400 },
};

type Data = Record<string, unknown>;
type BankMarket = 'share' | 'future' | 'etf';

function object(value: unknown): Data | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Data)
    : undefined;
}

function rows(value: unknown): Data[] {
  return Array.isArray(value) ? value.map(object).filter(Boolean) : [];
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function integer(value: unknown): number | undefined {
  if (
    !(
      typeof value === 'number' ||
      (typeof value === 'string' && /^-?\d+$/.test(value))
    )
  )
    return undefined;
  const result = Number(value);
  return Number.isSafeInteger(result) ? result : undefined;
}

function quotation(value: unknown): number | undefined {
  const q = object(value);
  if (!q) return undefined;
  const units = integer(q.units);
  const nano = q.nano === undefined ? 0 : integer(q.nano);
  if (
    units === undefined ||
    nano === undefined ||
    Math.abs(nano) >= 1e9 ||
    (units > 0 && nano < 0) ||
    (units < 0 && nano > 0)
  )
    return undefined;
  return units + nano / 1e9;
}

function timestamp(value: unknown): number | undefined {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : undefined;
}

function market(value: Data): BankMarket | undefined {
  const kind = text(value.instrumentType || value.instrumentKind)
    .replace(/^INSTRUMENT_TYPE_/, '')
    .toLowerCase();
  if (kind === 'share' || kind === 'etf') return kind;
  if (kind === 'future' || kind === 'futures') return 'future';
  return undefined;
}

function isMoex(value: Data): boolean {
  const board = text(value.classCode).toUpperCase();
  return (
    text(value.realExchange) === 'REAL_EXCHANGE_MOEX' ||
    /MOEX/i.test(text(value.exchange)) ||
    /^TQ[A-Z0-9]+$/.test(board) ||
    board === 'SPBFUT'
  );
}

@Injectable()
export class TBankMarketService {
  private readonly token: string;
  private readonly httpsAgent?: Agent;
  private queue: Promise<void> = Promise.resolve();
  private nextRequest = 0;
  private readonly firstHistory = new Map<
    string,
    { minute?: number; day?: number }
  >();

  constructor(config: ConfigService) {
    this.token = text(config.get<string>('TBANK_TOKEN'));
    const caFile = text(config.get<string>('TBANK_CA_FILE'));
    if (caFile) {
      try {
        this.httpsAgent = new Agent({
          ca: [...rootCertificates, readFileSync(caFile, 'utf8')],
          rejectUnauthorized: true,
        });
      } catch {
        throw new Error('TBank CA configuration is invalid');
      }
    }
  }

  get enabled(): boolean {
    return Boolean(this.token);
  }

  async search(query: string): Promise<InstrumentSearchResult[]> {
    if (!this.enabled || !validInstrumentQuery(query)) return [];
    const symbol = normalizeInstrumentQuery(query);
    const result = await this.request('InstrumentsService', 'FindInstrument', {
      query: symbol,
    });
    const found = new Map<string, InstrumentSearchResult>();
    for (const item of rows(result.instruments)) {
      const kind = market(item);
      const ticker = text(item.ticker).toUpperCase();
      const board = text(item.classCode).toUpperCase();
      // Offer boards that resolve unambiguously through the chart pipeline.
      if (
        !isMoex(item) ||
        !/^[A-Z0-9._-]{1,24}$/.test(ticker) ||
        !(
          (kind === 'share' && board === 'TQBR') ||
          (kind === 'etf' && (board === 'TQBR' || board === 'TQTF')) ||
          (kind === 'future' && board === 'SPBFUT')
        )
      )
        continue;
      found.set(`${kind}:${ticker}`, {
        provider: 'tbank',
        market: kind,
        ticker,
        name: text(item.name) || ticker,
      });
    }
    return [...found.values()]
      .sort(
        (a, b) =>
          Number(b.ticker === symbol) - Number(a.ticker === symbol) ||
          Number(b.market === 'share') - Number(a.market === 'share') ||
          a.ticker.localeCompare(b.ticker),
      )
      .slice(0, 10);
  }

  async resolve(ticker: string): Promise<MarketInstrument | null> {
    if (!this.enabled) return null;
    // An explicit board is supported without guessing between ambiguous tickers.
    const query = /^([A-Z0-9._-]{1,40})(?:@([A-Z0-9]{1,12}))?$/.exec(
      ticker.trim().toUpperCase(),
    );
    if (!query) return null;
    const [, symbol, board] = query;
    const result = await this.request('InstrumentsService', 'FindInstrument', {
      query: symbol,
    });
    const candidates = rows(result.instruments).filter(
      (item) =>
        text(item.ticker).toUpperCase() === symbol &&
        market(item) !== undefined &&
        isMoex(item) &&
        (!board || text(item.classCode).toUpperCase() === board),
    );
    // Funds moved to TQBR in 2026; the catalogue still includes old TQTF UIDs.
    const rank = (item: Data) => {
      const kind = market(item);
      if ((kind === 'share' || kind === 'etf') && item.classCode === 'TQBR')
        return 0;
      if (kind === 'etf' && item.classCode === 'TQTF') return 1;
      if (kind === 'future' && item.classCode === 'SPBFUT') return 0;
      return 2;
    };
    const best = Math.min(...candidates.map(rank));
    const preferred = candidates.filter((item) => rank(item) === best);
    const unique = new Map(
      (preferred.length && !board ? preferred : candidates).map((item) => [
        text(item.uid || item.instrumentUid),
        item,
      ]),
    );
    if (unique.size !== 1) return null;
    let detail = [...unique.values()][0];
    const uid = text(detail.uid || detail.instrumentUid);
    const kind = market(detail);
    if (!uid || !kind) return null;
    if (!quotation(detail.minPriceIncrement) || !text(detail.currency)) {
      const full = await this.request('InstrumentsService', 'GetInstrumentBy', {
        idType: 'INSTRUMENT_ID_TYPE_UID',
        id: uid,
      });
      detail = { ...detail, ...object(full.instrument) };
    }
    if (!(quotation(detail.minPriceIncrement) > 0) && kind === 'share') {
      const full = await this.request('InstrumentsService', 'ShareBy', {
        idType: 'INSTRUMENT_ID_TYPE_UID',
        id: uid,
      });
      detail = { ...detail, ...object(full.instrument) };
    }
    const increment = quotation(detail.minPriceIncrement);
    if (!(increment > 0) || !text(detail.currency)) return null;
    this.firstHistory.set(uid, {
      minute: timestamp(detail.first1minCandleDate),
      day: timestamp(detail.first1dayCandleDate),
    });
    return {
      provider: 'tbank',
      market: kind,
      uid,
      ticker: symbol,
      name: text(detail.name) || symbol,
      currency: text(detail.currency).toUpperCase(),
      minPriceIncrement: increment,
    };
  }

  async candles(
    instrument: MarketInstrument,
    timeframe: ChartTimeframe,
  ): Promise<MarketCandle[]> {
    this.assertInstrument(instrument);
    const config = INTERVALS[timeframe];
    if (!config) throw new Error('Unsupported TBank candle interval');
    const first = this.firstHistory.get(instrument.uid);
    const floor = Math.max(
      HISTORY_FLOOR,
      ((timeframe === '1d' ? first?.day : first?.minute) || 0) * 1000,
    );
    const candles = new Map<number, MarketCandle>();
    let to = Math.floor(Date.now() / 1000) * 1000;
    let window = config.days * DAY;
    for (let count = 0; count < MAX_REQUESTS && to > floor; count++) {
      const from = Math.max(floor, to - window);
      const response = await this.request('MarketDataService', 'GetCandles', {
        instrumentId: instrument.uid,
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        interval: config.interval,
        limit: config.limit,
      });
      const page = rows(response.candles);
      // Saturated responses may contain the oldest bars only. Retry the newest
      // half before advancing backwards, rather than silently skipping history.
      if (page.length >= config.limit) {
        if (window <= 1000) throw new Error('Invalid TBank candle page');
        window = Math.max(1000, Math.floor(window / 2000) * 1000);
        continue;
      }
      for (const raw of page) {
        const candle = this.candle(raw);
        if (
          candle &&
          candle.time * 1000 >= from &&
          candle.time * 1000 <= to &&
          !candles.has(candle.time)
        )
          candles.set(candle.time, candle);
      }
      if (candles.size >= TARGET_BARS) break;
      to = from; // Shared boundaries are intentional and deduplicated.
    }
    return [...candles.values()].sort((a, b) => a.time - b.time);
  }

  async quote(instrument: MarketInstrument): Promise<MarketQuote> {
    const quotes = await this.quoteMany([instrument]);
    const quote = quotes.get(instrument.uid);
    if (!quote) throw new Error('TBank last price is unavailable');
    return quote;
  }

  async quoteMany(
    instruments: MarketInstrument[],
  ): Promise<Map<string, MarketQuote>> {
    for (const instrument of instruments) this.assertInstrument(instrument);
    const quotes = new Map<string, MarketQuote>();
    if (!instruments.length) return quotes;
    const ids = [...new Set(instruments.map((instrument) => instrument.uid))];
    const response = await this.request('MarketDataService', 'GetLastPrices', {
      instrumentId: ids,
      lastPriceType: 'LAST_PRICE_EXCHANGE',
    });
    const requested = new Set(ids);
    for (const last of rows(response.lastPrices)) {
      const uid = text(last.instrumentUid);
      const price = quotation(last.price);
      const time = timestamp(last.time);
      if (requested.has(uid) && price > 0 && time !== undefined)
        quotes.set(uid, { price, time });
    }
    if (!quotes.size) return quotes;
    try {
      const close = await this.request('MarketDataService', 'GetClosePrices', {
        instruments: ids.map((instrumentId) => ({ instrumentId })),
      });
      for (const previous of rows(close.closePrices)) {
        const quote = quotes.get(text(previous.instrumentUid));
        if (!quote) continue;
        const previousClose = quotation(previous.price);
        const closeTime = timestamp(previous.time);
        const quoteDay = Math.floor(quote.time / 86400) * 86400;
        if (
          previousClose > 0 &&
          closeTime !== undefined &&
          closeTime < quoteDay
        )
          quote.previousClose = previousClose;
      }
    } catch {
      // The exchange last price remains useful when the close is unavailable.
    }
    return quotes;
  }

  private candle(raw: Data): MarketCandle | undefined {
    const time = timestamp(raw.time);
    const open = quotation(raw.open);
    const high = quotation(raw.high);
    const low = quotation(raw.low);
    const close = quotation(raw.close);
    const volume = integer(raw.volume);
    if (
      time === undefined ||
      ![open, high, low, close].every((price) => Number.isFinite(price)) ||
      volume === undefined ||
      volume < 0 ||
      low > Math.min(open, close) ||
      high < Math.max(open, close) ||
      low > high
    )
      return undefined;
    return { time, open, high, low, close, volume };
  }

  private assertInstrument(instrument: MarketInstrument): void {
    if (!this.enabled) throw new Error('TBANK_TOKEN is not configured');
    if (
      instrument.provider !== 'tbank' ||
      !instrument.uid ||
      !['share', 'future', 'etf'].includes(instrument.market)
    )
      throw new Error('Unsupported TBank instrument');
  }

  private request(service: string, method: string, body: Data): Promise<Data> {
    if (!this.enabled)
      return Promise.reject(new Error('TBANK_TOKEN is not configured'));
    const run = async (): Promise<Data> => {
      const delay = Math.max(0, this.nextRequest - Date.now());
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      this.nextRequest = Date.now() + 220;
      try {
        const response = await axios.post(BASE + service + '/' + method, body, {
          headers: {
            Authorization: `Bearer ${this.token}`,
            'Content-Type': 'application/json',
          },
          timeout: 15_000,
          maxRedirects: 0,
          httpsAgent: this.httpsAgent,
        });
        const data = object(response.data);
        if (!data) throw new Error('Invalid response');
        return data;
      } catch (error) {
        const status = object(object(error)?.response)?.status;
        const suffix =
          typeof status === 'number' && Number.isInteger(status)
            ? ` (HTTP ${status})`
            : '';
        // Never retain an Axios error/cause: its request config contains a token.
        throw new Error(`TBank market data request failed${suffix}`);
      }
    };
    const result = this.queue.then(run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
