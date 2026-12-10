import { Injectable } from '@nestjs/common';
import { TBankMarketService } from '../market/tbank-market.service';
import { BybitMarketService } from '../market/bybit-market.service';
import {
  CHART_TIMEFRAMES,
  ChartTimeframe,
  MarketInstrument,
  MarketQuote,
} from './chart.types';
import { renderMtpChart } from './mtp-renderer';
import {
  InstrumentSearchResult,
  normalizeInstrumentQuery,
  validInstrumentQuery,
} from '../market/instrument-search';

export interface ChartImage {
  png: Buffer;
  caption: string;
  instrument: MarketInstrument;
  timeframe: ChartTimeframe;
  createdAt: number;
  barTime: number;
  nextCheckAt: number;
}

const MAX_CACHE_BYTES = 48 * 1024 * 1024;
const MAX_INSTRUMENTS = 10;
const TTL = 30000;

@Injectable()
export class ChartService {
  private readonly cache = new Map<string, ChartImage>();
  private readonly pending = new Map<string, Promise<ChartImage>>();
  private readonly quotes = new Map<
    string,
    { at: number; value: Promise<MarketQuote> }
  >();
  private readonly warmups = new Map<string, Promise<void>>();
  private readonly instruments = new Map<string, number>();
  private readonly metadata = new Map<string, MarketInstrument>();
  private generation = 0;
  private cacheBytes = 0;
  private readonly searches = new Map<
    string,
    { expires: number; value: Promise<InstrumentSearchResult[]> }
  >();

  constructor(
    private readonly tbank: TBankMarketService,
    private readonly bybit: BybitMarketService,
  ) {}

  stats() {
    return {
      storage: 'RAM',
      images: this.cache.size,
      bytes: this.cacheBytes,
      maxBytes: MAX_CACHE_BYTES,
      instruments: this.instruments.size,
      maxInstruments: MAX_INSTRUMENTS,
      pending: this.pending.size,
    };
  }

  async resolve(ticker: string): Promise<MarketInstrument | null> {
    ticker = normalizeInstrumentQuery(ticker);
    const bankCached = [...this.metadata.values()].find(
      (item) =>
        item.provider === 'tbank' &&
        item.ticker === ticker.trim().toUpperCase(),
    );
    if (bankCached) return bankCached;
    let crypto: MarketInstrument | null = null;
    let bybitUnavailable = false;
    try {
      crypto = await this.bybit.resolve(ticker);
    } catch {
      bybitUnavailable = true;
    }
    if (crypto) return this.remember(crypto);
    const bank = this.tbank.enabled ? await this.tbank.resolve(ticker) : null;
    if (!bank && bybitUnavailable)
      throw new Error('Bybit temporarily unavailable');
    return bank ? this.remember(bank) : null;
  }

  async search(query: string): Promise<InstrumentSearchResult[]> {
    if (!validInstrumentQuery(query)) return [];
    const key = normalizeInstrumentQuery(query);
    const cached = this.searches.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;
    const value = (async () => {
      const [bank, crypto] = await Promise.allSettled([
        this.tbank.enabled ? this.tbank.search(key) : Promise.resolve([]),
        this.bybit.resolve(key),
      ]);
      const result: InstrumentSearchResult[] =
        bank.status === 'fulfilled' ? [...bank.value] : [];
      if (crypto.status === 'fulfilled' && crypto.value) {
        const { provider, market, ticker, name } = crypto.value;
        result.unshift({ provider, market, ticker, name });
      }
      if (
        !result.length &&
        (bank.status === 'rejected' || crypto.status === 'rejected')
      )
        throw new Error('Instrument search temporarily unavailable');
      return result.slice(0, 10);
    })();
    this.searches.delete(key);
    this.searches.set(key, { expires: Date.now() + 60000, value });
    while (this.searches.size > 10)
      this.searches.delete(this.searches.keys().next().value);
    try {
      return await value;
    } catch (error) {
      if (this.searches.get(key)?.value === value) this.searches.delete(key);
      throw error;
    }
  }

  async resolveExact(provider: string, market: string, ticker: string) {
    const cached = this.metadata.get(`${provider}:${market}:${ticker}`);
    if (cached) return cached;
    const instrument =
      provider === 'bybit'
        ? await this.bybit.resolve(ticker + (market === 'spot' ? '' : '.P'))
        : provider === 'tbank' && this.tbank.enabled
        ? await this.tbank.resolve(ticker)
        : null;
    return instrument?.provider === provider && instrument.market === market
      ? this.remember(instrument)
      : null;
  }

  private remember(instrument: MarketInstrument) {
    const key = `${instrument.provider}:${instrument.market}:${instrument.ticker}`;
    this.metadata.delete(key);
    this.metadata.set(key, instrument);
    if (this.metadata.size > MAX_INSTRUMENTS)
      this.metadata.delete(this.metadata.keys().next().value);
    return instrument;
  }

  private key(instrument: MarketInstrument, timeframe?: ChartTimeframe) {
    return `${instrument.provider}:${instrument.market}:${instrument.uid}:${
      timeframe || ''
    }`;
  }

  get(
    instrument: MarketInstrument,
    timeframe: ChartTimeframe,
    background = false,
  ): Promise<ChartImage> {
    const group = this.key(instrument);
    if (background && !this.instruments.has(group))
      return Promise.reject(new Error('Instrument evicted'));
    const generation = background
      ? this.instruments.get(group)
      : this.touchInstrument(group);
    const key = this.key(instrument, timeframe);
    const cached = this.cache.get(key);
    if (cached && Date.now() < cached.nextCheckAt) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return Promise.resolve(cached);
    }
    const existing = this.pending.get(key);
    if (existing) return existing;
    const work = this.generate(instrument, timeframe, cached)
      .then((image) => {
        if (this.instruments.get(group) !== generation) return image;
        const old = this.cache.get(key);
        if (old) this.cacheBytes -= old.png.length;
        this.cache.delete(key);
        this.cache.set(key, image);
        this.cacheBytes += image.png.length;
        while (this.cacheBytes > MAX_CACHE_BYTES && this.cache.size > 1) {
          this.evictInstrument(this.instruments.keys().next().value);
        }
        return image;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }

  private touchInstrument(key: string) {
    const generation = this.instruments.get(key) ?? ++this.generation;
    this.instruments.delete(key);
    this.instruments.set(key, generation);
    while (this.instruments.size > MAX_INSTRUMENTS)
      this.evictInstrument(this.instruments.keys().next().value);
    return generation;
  }

  private evictInstrument(group: string) {
    this.instruments.delete(group);
    this.quotes.delete(group);
    for (const [key, image] of this.cache) {
      if (key.startsWith(group)) {
        this.cacheBytes -= image.png.length;
        this.cache.delete(key);
      }
    }
  }

  private quote(instrument: MarketInstrument) {
    const key = this.key(instrument);
    const cached = this.quotes.get(key);
    if (cached && Date.now() - cached.at < TTL) return cached.value;
    const provider = instrument.provider === 'bybit' ? this.bybit : this.tbank;
    const value = provider.quote(instrument).catch((error) => {
      this.quotes.delete(key);
      throw error;
    });
    this.quotes.delete(key);
    this.quotes.set(key, { at: Date.now(), value });
    if (this.quotes.size > MAX_INSTRUMENTS)
      this.quotes.delete(this.quotes.keys().next().value);
    return value;
  }

  private async generate(
    instrument: MarketInstrument,
    timeframe: ChartTimeframe,
    cached?: ChartImage,
  ): Promise<ChartImage> {
    const provider = instrument.provider === 'bybit' ? this.bybit : this.tbank;
    const candles = await provider.candles(instrument, timeframe);
    if (!candles.length) throw new Error('Для инструмента пока нет свечей');
    const barTime = candles[candles.length - 1].time;
    const seconds = CHART_TIMEFRAMES.find(
      (item) => item.key === timeframe,
    ).seconds;
    const nextCheckAt = Math.max(
      (barTime + seconds) * 1000,
      Date.now() + Math.min(seconds * 1000, 60000),
    );
    if (cached && cached.barTime === barTime) return { ...cached, nextCheckAt };
    const quote = await this.quote(instrument);
    const png = renderMtpChart({ instrument, timeframe, candles, quote });
    const label = CHART_TIMEFRAMES.find((item) => item.key === timeframe).label;
    const date = new Intl.DateTimeFormat('ru-RU', {
      timeZone: 'Europe/Moscow',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(quote.time * 1000));
    const change =
      quote.changePercent24h ??
      (quote.previousClose > 0
        ? (quote.price / quote.previousClose - 1) * 100
        : undefined);
    const changeText = Number.isFinite(change)
      ? ` ${change < 0 ? '📉' : '📈'} ${change >= 0 ? '+' : ''}${change.toFixed(
          2,
        )}%${instrument.provider === 'bybit' ? ' за 24ч' : ' к закрытию'}`
      : '';
    return {
      png,
      instrument,
      timeframe,
      createdAt: Date.now(),
      barTime,
      nextCheckAt,
      caption:
        `${instrument.ticker} · ${label}\n` +
        `<b>${quote.price.toLocaleString('ru-RU', {
          maximumFractionDigits: 8,
        })} ${instrument.currency.toUpperCase()}${changeText}</b>\n` +
        `Источник: ${
          instrument.provider === 'bybit'
            ? `Bybit (${instrument.market})`
            : 'Т-Банк'
        } · ${date} МСК`,
    };
  }

  warm(instrument: MarketInstrument): void {
    const key = this.key(instrument);
    if (this.warmups.has(key) || this.warmups.size >= 2) return;
    const work = (async () => {
      for (const timeframe of CHART_TIMEFRAMES) {
        if (!this.instruments.has(key)) break;
        try {
          await this.get(instrument, timeframe.key, true);
        } catch {
          /* Retry on explicit selection. */
        }
      }
    })().finally(() => this.warmups.delete(key));
    this.warmups.set(key, work);
  }
}
