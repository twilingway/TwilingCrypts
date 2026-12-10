import { ChartService } from './chart.service';
import { renderMtpChart } from './mtp-renderer';
import { MarketCandle, MarketInstrument } from './chart.types';

jest.mock('./mtp-renderer', () => ({
  renderMtpChart: jest.fn(() => Buffer.from('png')),
}));

describe('RAM chart cache', () => {
  const instrument: MarketInstrument = {
    provider: 'bybit',
    market: 'spot',
    uid: 'spot:BTCUSDT',
    ticker: 'BTCUSDT',
    name: 'BTC',
    currency: 'USDT',
    minPriceIncrement: 0.01,
  };
  let now: number;
  let bar: MarketCandle;
  let provider: any;
  let service: ChartService;

  beforeEach(() => {
    jest.clearAllMocks();
    (renderMtpChart as jest.Mock).mockImplementation(() => Buffer.from('png'));
    now = 3600 * 1000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    bar = { time: 3600, open: 100, close: 101, high: 102, low: 99, volume: 5 };
    provider = {
      resolve: jest.fn().mockResolvedValue(instrument),
      candles: jest.fn().mockImplementation(async () => [bar]),
      quote: jest.fn().mockResolvedValue({ price: 101, time: 3600 }),
    };
    service = new ChartService({ enabled: false } as any, provider);
  });
  afterEach(() => jest.restoreAllMocks());

  it('keeps the PNG for the whole bar instead of expiring it after 30 seconds', async () => {
    const first = await service.get(instrument, '1h');
    now += 45 * 60 * 1000;
    const second = await service.get(instrument, '1h');
    expect(second.png).toBe(first.png);
    expect(provider.candles).toHaveBeenCalledTimes(1);
    expect(renderMtpChart).toHaveBeenCalledTimes(1);
  });

  it('checks after the boundary but does not redraw a closed market with no new bar', async () => {
    const first = await service.get(instrument, '5m');
    now += 6 * 60 * 1000;
    const second = await service.get(instrument, '5m');
    expect(second.png).toBe(first.png);
    expect(provider.candles).toHaveBeenCalledTimes(2);
    expect(renderMtpChart).toHaveBeenCalledTimes(1);
  });

  it('regenerates when a new native candle is present', async () => {
    await service.get(instrument, '5m');
    now += 6 * 60 * 1000;
    bar = { ...bar, time: 3900 };
    await service.get(instrument, '5m');
    expect(renderMtpChart).toHaveBeenCalledTimes(2);
  });

  it('coalesces simultaneous misses and isolates timeframe cache entries', async () => {
    const images = await Promise.all([
      service.get(instrument, '5m'),
      service.get(instrument, '5m'),
      service.get(instrument, '15m'),
    ]);
    expect(images[0]).toBe(images[1]);
    expect(provider.candles).toHaveBeenCalledTimes(2);
    expect(provider.quote).toHaveBeenCalledTimes(1);
  });

  it('does not make the Russian provider depend on Bybit being online', async () => {
    provider.resolve.mockRejectedValue(new Error('unavailable'));
    const bank = {
      ...instrument,
      provider: 'tbank',
      market: 'share',
      ticker: 'SBER',
    };
    const tbank = { enabled: true, resolve: jest.fn().mockResolvedValue(bank) };
    await expect(
      new ChartService(tbank as any, provider).resolve('SBER'),
    ).resolves.toBe(bank);
  });

  it('keeps at most ten instruments and evicts every timeframe together using recency', async () => {
    const items = Array.from({ length: 11 }, (_, index) => ({
      ...instrument,
      uid: `spot:COIN${index}USDT`,
      ticker: `COIN${index}USDT`,
    }));
    for (const item of items.slice(0, 10)) {
      await service.get(item, '5m');
      await service.get(item, '1h');
    }
    const first = await service.get(items[0], '5m');
    await service.get(items[10], '5m');
    expect(service.stats().instruments).toBe(10);
    expect(service.stats().images).toBe(19);
    expect((await service.get(items[0], '5m')).png).toBe(first.png);
    const calls = provider.candles.mock.calls.length;
    await service.get(items[1], '1h');
    expect(provider.candles.mock.calls.length).toBe(calls + 1);
    expect(service.stats().instruments).toBe(10);
  });

  it('resolves VTB and Russian aliases through the canonical ticker', async () => {
    provider.resolve.mockResolvedValue(null);
    const bank = {
      ...instrument,
      provider: 'tbank',
      market: 'share',
      ticker: 'VTBR',
    };
    const tbank = { enabled: true, resolve: jest.fn().mockResolvedValue(bank) };
    service = new ChartService(tbank as any, provider);
    await expect(service.resolve('VTB')).resolves.toBe(bank);
    await expect(service.resolve('ВТБ')).resolves.toBe(bank);
    expect(tbank.resolve).toHaveBeenCalledWith('VTBR');
    expect(tbank.resolve).toHaveBeenCalledTimes(1);
  });

  it('shares search requests, caps results and keeps the selected provider explicit', async () => {
    const items = Array.from({ length: 12 }, (_, index) => ({
      provider: 'tbank',
      market: 'share',
      ticker: `BANK${index}`,
      name: 'Bank',
    }));
    const tbank = { enabled: true, search: jest.fn().mockResolvedValue(items) };
    service = new ChartService(tbank as any, provider);
    const [a, b] = await Promise.all([
      service.search('BANK'),
      service.search('bank'),
    ]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(10);
    expect(a[0]).toMatchObject({ provider: 'bybit', market: 'spot' });
    expect(tbank.search).toHaveBeenCalledTimes(1);
    expect(items).toHaveLength(12);
  });

  it('still returns Russian search results when Bybit fails and retries a wholly failed search', async () => {
    const item = {
      provider: 'tbank',
      market: 'share',
      ticker: 'VTBR',
      name: 'ВТБ',
    };
    const tbank = {
      enabled: true,
      search: jest.fn().mockRejectedValue(new Error('offline')),
    };
    provider.resolve.mockRejectedValue(new Error('offline'));
    service = new ChartService(tbank as any, provider);
    await expect(service.search('VTB')).rejects.toThrow(
      'temporarily unavailable',
    );
    tbank.search.mockResolvedValue([item]);
    await expect(service.search('VTB')).resolves.toEqual([item]);
  });

  it('keeps only ten RAM search entries and retries an evicted query', async () => {
    provider.resolve.mockResolvedValue(null);
    const tbank = { enabled: true, search: jest.fn().mockResolvedValue([]) };
    service = new ChartService(tbank as any, provider);
    for (let index = 0; index < 11; index++)
      await service.search(`QUERY${index}`);
    await service.search('QUERY0');
    expect(tbank.search).toHaveBeenCalledTimes(12);
  });
});
