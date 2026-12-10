import { of, throwError } from 'rxjs';
import { TasksService } from './tasks.service';

describe('CoinMarketCap ranking', () => {
  function setup() {
    const data = [
      { symbol: 'BTC', quote: { USD: { price: 100, percent_change_24h: 2 } } },
    ];
    const get = jest.fn().mockReturnValue(of({ data: { data } }));
    return {
      data,
      get,
      service: new TasksService(
        { get: () => 'test-key' } as any,
        { get } as any,
      ),
    };
  }

  it('loads the top ranking without requesting Binance or Bitfinex', async () => {
    const { data, get, service } = setup();
    await service.onModuleInit();
    expect(service.currencyCoinmarketcap).toEqual(data);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(
      expect.stringContaining('sort=market_cap'),
      expect.anything(),
    );
  });

  it('retains the last good ranking on network failure', async () => {
    const { data, get, service } = setup();
    await service.onModuleInit();
    get.mockReturnValue(throwError(() => new Error('timeout')));
    await expect(service.getTop10Currency()).rejects.toThrow(
      'CoinMarketCap ranking unavailable',
    );
    expect(service.currencyCoinmarketcap).toEqual(data);
  });

  it('keeps startup available when the ranking API is down', async () => {
    const { get, service } = setup();
    get.mockReturnValue(throwError(() => ({ response: { status: 401 } })));
    await expect(service.onModuleInit()).resolves.toBeUndefined();
    expect(service.currencyCoinmarketcap).toEqual([]);
  });
});
