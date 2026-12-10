import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { readFileSync } from 'fs';
import { Agent } from 'https';
import { rootCertificates } from 'tls';

const BASE = 'https://iss.moex.com/iss/engines/stock/markets/';
const TTL = 30_000;
type Row = Record<string, unknown>;
export interface MoexShare {
  ticker: string;
  name: string;
  price: number | null;
  changePercent: number | null;
  capitalization: number;
  time: string;
}
export interface MoexIndex {
  ticker: 'IMOEX';
  name: string;
  price: number;
  changePercent: number | null;
  time: string;
  delayed: boolean;
}
type Snapshot<T> = { value?: T; expires: number; pending?: Promise<T> };

function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function positive(...values: unknown[]): number | null {
  for (const value of values) {
    const result = number(value);
    if (result !== null && result > 0) return result;
  }
  return null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function table(payload: unknown, key: string, required: string[]): Row[] {
  const block = (payload as Record<string, unknown>)?.[key] as {
    columns?: unknown;
    data?: unknown;
  };
  if (
    !block ||
    !Array.isArray(block.columns) ||
    !block.columns.every((column) => typeof column === 'string') ||
    !Array.isArray(block.data) ||
    required.some((column) => !(block.columns as unknown[]).includes(column))
  )
    throw new Error('Invalid ISS table');
  const columns = block.columns as string[];
  if (new Set(columns).size !== columns.length)
    throw new Error('Invalid ISS columns');
  return block.data.map((values: unknown) => {
    if (!Array.isArray(values) || values.length !== columns.length)
      throw new Error('Invalid ISS row');
    return Object.fromEntries(columns.map((column, i) => [column, values[i]]));
  });
}

function time(row: Row): string {
  return text(row.SYSTIME) || text(row.UPDATETIME);
}

function percent(price: number | null, previous: unknown): number | null {
  const close = positive(previous);
  if (price === null || close === null) return null;
  return number((price / close - 1) * 100);
}

@Injectable()
export class MoexMarketService {
  private readonly httpsAgent?: Agent;
  private readonly top: Snapshot<MoexShare[]> = { expires: 0 };
  private readonly index: Snapshot<MoexIndex> = { expires: 0 };

  constructor(config: ConfigService) {
    const caFile =
      config.get<string>('MOEX_CA_FILE') || config.get<string>('TBANK_CA_FILE');
    if (caFile) {
      try {
        this.httpsAgent = new Agent({
          ca: [...rootCertificates, readFileSync(caFile, 'utf8')],
          rejectUnauthorized: true,
        });
      } catch {
        throw new Error('Не удалось загрузить сертификат MOEX');
      }
    }
  }

  async getTop10(): Promise<MoexShare[]> {
    return this.cached(this.top, async () => {
      const securities = new Map<string, Row>();
      const market = new Map<string, Row>();
      for (let start = 0; ; start += 100) {
        if (start >= 10_000) throw new Error('ISS pagination limit');
        const payload = await this.request(
          'shares/boards/TQBR/securities.json',
          {
            start,
            limit: 100,
          },
        );
        const shares = table(payload, 'securities', ['SECID', 'BOARDID']);
        const quotes = table(payload, 'marketdata', [
          'SECID',
          'BOARDID',
          'ISSUECAPITALIZATION',
        ]);
        let added = 0;
        for (const row of shares) {
          if (text(row.BOARDID) !== 'TQBR' || !text(row.SECID)) continue;
          const ticker = text(row.SECID);
          if (!securities.has(ticker)) added++;
          securities.set(ticker, row);
        }
        for (const row of quotes) {
          if (text(row.BOARDID) === 'TQBR' && text(row.SECID))
            market.set(text(row.SECID), row);
        }
        // Some ISS board endpoints return the entire board and ignore pagination.
        if (shares.length < 100 || added === 0) break;
      }
      const result: MoexShare[] = [];
      for (const [ticker, security] of securities) {
        const quote = market.get(ticker);
        if (!quote) continue;
        const capitalization = positive(quote.ISSUECAPITALIZATION);
        if (capitalization === null) continue;
        const last = positive(quote.LAST);
        const price = positive(
          quote.LAST,
          quote.MARKETPRICE,
          quote.LCURRENTPRICE,
          security.PREVPRICE,
        );
        // LASTCHANGEPRCNT is the last trade's tick change, not the daily return.
        const changePercent =
          last !== null
            ? number(quote.LASTTOPREVPRICE) ??
              percent(price, security.PREVPRICE)
            : percent(price, security.PREVPRICE);
        result.push({
          ticker,
          name: text(security.SHORTNAME) || text(security.SECNAME) || ticker,
          price,
          changePercent,
          capitalization,
          time: time(quote),
        });
      }
      if (!result.length) throw new Error('ISS returned no valid shares');
      return result
        .sort(
          (a, b) =>
            b.capitalization - a.capitalization ||
            a.ticker.localeCompare(b.ticker),
        )
        .slice(0, 10);
    });
  }

  async getIndex(): Promise<MoexIndex> {
    return this.cached(this.index, async () => {
      const payload = await this.request('index/securities/IMOEX.json');
      const securities = table(payload, 'securities', ['SECID']);
      const quotes = table(payload, 'marketdata', ['SECID']);
      const security = securities.find((row) => row.SECID === 'IMOEX');
      const quote = quotes.find(
        (row) =>
          row.SECID === 'IMOEX' &&
          (!security?.BOARDID || row.BOARDID === security.BOARDID),
      );
      const price = quote && positive(quote.CURRENTVALUE, quote.LASTVALUE);
      if (!security || !quote || price == null)
        throw new Error('ISS returned no valid index');
      return {
        ticker: 'IMOEX',
        name:
          text(security.NAME) || text(security.SHORTNAME) || 'Индекс МосБиржи',
        price,
        changePercent:
          percent(price, quote.PREV_DAY_CLOSE) ??
          (positive(quote.CURRENTVALUE) !== null
            ? number(quote.PREV_DAY_CLOSE_CHANGEPRC)
            : null),
        time: time(quote),
        delayed: true,
      };
    });
  }

  private async request(path: string, params: Record<string, unknown> = {}) {
    const response = await axios.get(BASE + path, {
      params: {
        'iss.meta': 'off',
        'iss.only': 'securities,marketdata',
        ...params,
      },
      timeout: 15_000,
      httpsAgent: this.httpsAgent,
    });
    return response.data;
  }

  private async cached<T>(
    snapshot: Snapshot<T>,
    load: () => Promise<T>,
  ): Promise<T> {
    if (snapshot.value !== undefined && Date.now() < snapshot.expires)
      return snapshot.value;
    if (snapshot.pending) return snapshot.pending;
    snapshot.pending = (async () => {
      try {
        const value = await load();
        snapshot.value = value;
        snapshot.expires = Date.now() + TTL;
        return value;
      } catch {
        throw new Error('Данные Московской биржи временно недоступны');
      } finally {
        snapshot.pending = undefined;
      }
    })();
    return snapshot.pending;
  }
}
