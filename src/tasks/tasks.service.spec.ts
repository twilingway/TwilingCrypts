import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { of, throwError } from 'rxjs';
import { TasksService } from './tasks.service';

describe('market feeds', () => {
  const top = [
    { symbol: 'BTC', quote: { USD: { price: 1, percent_change_24h: '1' } } },
  ];
  const binance = [{ symbol: 'BTCUSDT' }];
  const bitfinex = [['tBTCUSD', 1]];
  let get: jest.Mock;
  let service: TasksService;

  beforeEach(() => {
    get = jest.fn((url: string) =>
      of({
        data: url.includes('coinmarketcap')
          ? { data: top }
          : url.includes('binance')
          ? binance
          : bitfinex,
      }),
    );
    service = new TasksService(
      { get: () => 'test-key' } as unknown as ConfigService,
      { get } as unknown as HttpService,
    );
  });

  it('loads all feeds at startup and uses the public Bitfinex endpoint', async () => {
    await service.onModuleInit();
    expect(service.currencyCoinmarketcap).toEqual(top);
    expect(service.binance).toEqual(binance);
    expect(service.bitfinex).toEqual(bitfinex);
    expect(get).toHaveBeenCalledWith(
      'https://api-pub.bitfinex.com/v2/tickers?symbols=ALL',
      expect.anything(),
    );
  });

  it('keeps the previous data when a refresh loses its connection', async () => {
    await service.getBinanceSymbols();
    get.mockReturnValue(throwError(() => ({ code: 'ETIMEDOUT' })));
    await expect(service.getBinanceSymbols()).rejects.toThrow(
      'Binance request failed (ETIMEDOUT)',
    );
    expect(service.binance).toEqual(binance);
  });

  it('initializes the other feeds when CoinMarketCap rejects the key', async () => {
    get.mockImplementation((url: string) =>
      url.includes('coinmarketcap')
        ? throwError(() => ({ response: { status: 401 } }))
        : of({ data: url.includes('binance') ? binance : bitfinex }),
    );
    await expect(service.onModuleInit()).resolves.toBeUndefined();
    expect(service.currencyCoinmarketcap).toEqual([]);
    expect(service.binance).toEqual(binance);
    expect(service.bitfinex).toEqual(bitfinex);
  });
});
