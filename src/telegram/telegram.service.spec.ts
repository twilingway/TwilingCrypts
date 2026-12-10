import { ConfigService } from '@nestjs/config';
import { TasksService } from '../tasks/tasks.service';
import { TelegramService } from './telegram.service';

describe('bot commands', () => {
  function setup(binance = [], bitfinex = [], currencyCoinmarketcap = []) {
    const service = new TelegramService(
      { get: () => '123:test' } as unknown as ConfigService,
      { binance, bitfinex, currencyCoinmarketcap } as unknown as TasksService,
    );
    const ctx = {
      message: { from: { id: 1 } },
      reply: jest.fn().mockResolvedValue({}),
      telegram: { setMyCommands: jest.fn().mockResolvedValue(true) },
    };
    return { service, ctx };
  }

  it('answers /start and /help', async () => {
    const { service, ctx } = setup();
    await service.startCommand(ctx as any);
    expect(ctx.reply).toHaveBeenLastCalledWith(
      expect.stringContaining('Welcome to TwilingCryptsBot'),
      expect.anything(),
    );
    await service.getMessage('/help', ctx as any);
    expect(ctx.reply).toHaveBeenLastCalledWith(
      expect.stringContaining('!BTC'),
      expect.anything(),
    );
  });

  it('answers /index with current CoinMarketCap data', async () => {
    const { service, ctx } = setup(
      [],
      [],
      [
        {
          symbol: 'BTC',
          quote: { USD: { price: 100, percent_change_24h: '2' } },
        },
      ],
    );
    await service.getMessage('/index', ctx as any);
    expect(ctx.reply).toHaveBeenCalledWith(
      expect.stringContaining('BTC'),
      expect.anything(),
    );
    expect(ctx.reply).toHaveBeenCalledWith(
      expect.stringContaining('2.00%'),
      expect.anything(),
    );
  });

  it('uses Bitfinex when Binance is unavailable', async () => {
    const { service, ctx } = setup(
      [],
      [['tBTCUSD', 100, 1, 101, 1, 1, 0.02, 100]],
    );
    await service.getMessage('!BTC', ctx as any);
    expect(ctx.reply).toHaveBeenCalledWith(
      expect.stringContaining('www.bitfinex.com'),
      expect.anything(),
    );
  });

  it('reports an empty cache', async () => {
    const { service, ctx } = setup();
    await service.getMessage('!BTC', ctx as any);
    expect(ctx.reply).toHaveBeenCalledWith(
      expect.stringContaining('Data Empty'),
      expect.anything(),
    );
  });
});
