import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { rootCertificates } from 'tls';
import { MoexMarketService } from './moex-market.service';

jest.mock('axios');
const get = axios.get as jest.MockedFunction<typeof axios.get>;
const NOW = 1_800_000_000_000;
type Table = { columns: string[]; data: unknown[][] };
type Fixture = { securities: Table; marketdata: Table };

function fixture(name: 'shares' | 'index'): Fixture {
  return JSON.parse(
    readFileSync(resolve(__dirname, `fixtures/moex-${name}.json`), 'utf8'),
  );
}

function row(table: Table, values: unknown[]): Record<string, unknown> {
  return Object.fromEntries(
    table.columns.map((column, i) => [column, values[i]]),
  );
}

function set(table: Table, values: unknown[], key: string, value: unknown) {
  values[table.columns.indexOf(key)] = value;
}

function page(source: Fixture, start: number, end: number): Fixture {
  const securities = source.securities.data.slice(start, end);
  const ids = new Set(
    securities.map((values) => row(source.securities, values).SECID),
  );
  return {
    securities: { columns: source.securities.columns, data: securities },
    marketdata: {
      columns: source.marketdata.columns,
      data: source.marketdata.data.filter((values) =>
        ids.has(row(source.marketdata, values).SECID),
      ),
    },
  };
}

describe('MoexMarketService', () => {
  let service: MoexMarketService;

  beforeEach(() => {
    get.mockReset();
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    service = new MoexMarketService(new ConfigService({}));
  });

  afterEach(() => jest.restoreAllMocks());

  it('paginates beyond 100, joins SECID and ranks actual share capitalization', async () => {
    const source = fixture('shares');
    const expected = source.marketdata.data
      .map((values) => row(source.marketdata, values))
      .filter(
        (quote) =>
          quote.BOARDID === 'TQBR' &&
          typeof quote.ISSUECAPITALIZATION === 'number' &&
          quote.ISSUECAPITALIZATION > 0,
      )
      .sort(
        (a, b) => Number(b.ISSUECAPITALIZATION) - Number(a.ISSUECAPITALIZATION),
      )
      .slice(0, 10);
    get.mockImplementation(async (_url, config) => {
      const start = Number(config.params.start);
      const result = page(source, start, start + 100);
      result.marketdata.data.reverse();
      return { data: result };
    });
    const result = await service.getTop10();
    expect(result.map((share) => share.ticker)).toEqual(
      expected.map((quote) => quote.SECID),
    );
    expect(result.map((share) => share.capitalization)).toEqual(
      expected.map((quote) => quote.ISSUECAPITALIZATION),
    );
    expect(get.mock.calls.map((call) => call[1].params.start)).toEqual([
      0, 100, 200, 300, 400, 500,
    ]);
    expect(get).toHaveBeenCalledWith(
      expect.stringContaining('/shares/boards/TQBR/securities.json'),
      expect.objectContaining({ timeout: 15_000 }),
    );
  });

  it('maps shuffled columns, keeps preferred shares separate and ignores trading volume', async () => {
    const source = page(fixture('shares'), 0, 3);
    source.securities.data.forEach((values, i) => {
      set(source.securities, values, 'SECID', ['SBER', 'SBERP', 'BAD'][i]);
    });
    source.marketdata.data.forEach((values, i) => {
      set(source.marketdata, values, 'SECID', ['SBER', 'SBERP', 'BAD'][i]);
      set(
        source.marketdata,
        values,
        'ISSUECAPITALIZATION',
        [1000, 2000, Infinity][i],
      );
      set(source.marketdata, values, 'VALTODAY', [1e15, 1, 1e20][i]);
    });
    for (const table of [source.securities, source.marketdata]) {
      table.columns.reverse();
      table.data.forEach((values) => values.reverse());
    }
    get.mockResolvedValue({ data: source });
    expect((await service.getTop10()).map((share) => share.ticker)).toEqual([
      'SBERP',
      'SBER',
    ]);
  });

  it('uses the daily return and real fallback prices, never the last tick change', async () => {
    const source = page(fixture('shares'), 0, 1);
    const security = source.securities.data[0];
    const quote = source.marketdata.data[0];
    set(source.securities, security, 'PREVPRICE', 100);
    set(source.marketdata, quote, 'LAST', null);
    set(source.marketdata, quote, 'MARKETPRICE', 105);
    set(source.marketdata, quote, 'LASTTOPREVPRICE', 77);
    set(source.marketdata, quote, 'LASTCHANGEPRCNT', 88);
    get.mockResolvedValue({ data: source });
    const result = await service.getTop10();
    expect(result[0].price).toBe(105);
    expect(result[0].changePercent).toBeCloseTo(5);
    expect(result[0].time).toBe('2026-12-10 12:49:15');
  });

  it('reads the real positive IMOEX daily movement rather than its last tick', async () => {
    get.mockResolvedValue({ data: fixture('index') });
    const result = await service.getIndex();
    expect(result).toMatchObject({
      ticker: 'IMOEX',
      name: 'Индекс МосБиржи',
      price: 2240.9,
      time: '2026-12-10 12:49:13',
      delayed: true,
    });
    expect(result.changePercent).toBeCloseTo(0.18, 2);
    expect(result.changePercent).not.toBe(0.02);
  });

  it('shares in-flight requests and caches each result for only 30 seconds', async () => {
    get.mockResolvedValue({ data: fixture('index') });
    await Promise.all([
      service.getIndex(),
      service.getIndex(),
      service.getIndex(),
    ]);
    await service.getIndex();
    expect(get).toHaveBeenCalledTimes(1);
    (Date.now as jest.Mock).mockReturnValue(NOW + 30_001);
    await service.getIndex();
    expect(get).toHaveBeenCalledTimes(2);
    get.mockResolvedValue({ data: page(fixture('shares'), 0, 1) });
    await service.getTop10();
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('handles a board ignoring pagination without looping or duplicate shares', async () => {
    get.mockResolvedValue({ data: fixture('shares') });
    const result = await service.getTop10();
    expect(get).toHaveBeenCalledTimes(2);
    expect(result).toHaveLength(10);
    expect(new Set(result.map((share) => share.ticker)).size).toBe(10);
  });

  it('sanitizes failed requests, clears pending state, and never caches malformed payloads', async () => {
    get.mockRejectedValueOnce(new Error('secret header and private path'));
    await expect(service.getIndex()).rejects.toThrow(
      'Данные Московской биржи временно недоступны',
    );
    get.mockResolvedValueOnce({
      data: { securities: { columns: [], data: [] } },
    });
    await expect(service.getIndex()).rejects.toThrow(
      'Данные Московской биржи временно недоступны',
    );
    const invalid = fixture('index');
    set(
      invalid.marketdata,
      invalid.marketdata.data[0],
      'CURRENTVALUE',
      Infinity,
    );
    set(invalid.marketdata, invalid.marketdata.data[0], 'LASTVALUE', null);
    get.mockResolvedValueOnce({ data: invalid });
    await expect(service.getIndex()).rejects.toThrow(
      'Данные Московской биржи временно недоступны',
    );
    get.mockResolvedValueOnce({ data: fixture('index') });
    expect((await service.getIndex()).price).toBe(2240.9);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('uses only an endpoint-scoped additional public CA and retains standard roots', async () => {
    const caPath = resolve(__dirname, 'fixtures/moex-shares.json');
    service = new MoexMarketService(
      new ConfigService({ TBANK_CA_FILE: caPath }),
    );
    get.mockResolvedValue({ data: fixture('index') });
    await service.getIndex();
    const agent = get.mock.calls[0][1].httpsAgent;
    expect(agent.options.rejectUnauthorized).toBe(true);
    expect(agent.options.ca.slice(0, -1)).toEqual([...rootCertificates]);
    expect(agent.options.ca[agent.options.ca.length - 1]).toBe(
      readFileSync(caPath, 'utf8'),
    );
  });
});
