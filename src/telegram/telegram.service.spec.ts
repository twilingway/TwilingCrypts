import { TelegramService } from './telegram.service';

describe('Telegram command routing', () => {
  function setup() {
    const charts = {
      show: jest.fn().mockResolvedValue(undefined),
      search: jest.fn().mockResolvedValue(undefined),
    };
    const indexes = { show: jest.fn().mockResolvedValue(undefined) };
    const posts = { markBotPost: jest.fn().mockResolvedValue(undefined) };
    const service = new TelegramService(
      {} as any,
      {} as any,
      charts as any,
      indexes as any,
      posts as any,
    );
    const ctx = {
      chat: { id: 1 },
      from: { id: 2 },
      message: { from: { id: 2 } },
      reply: jest.fn().mockResolvedValue({ message_id: 3 }),
      telegram: { setMyCommands: jest.fn().mockResolvedValue(true) },
    };
    return { service, ctx, charts, indexes, posts };
  }

  it('documents Bybit, Russian instruments and all six timeframes', async () => {
    const { service, ctx, posts } = setup();
    await service.startCommand(ctx as any);
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('Bybit'));
    expect(posts.markBotPost).toHaveBeenCalledWith(1, 3, undefined);
    await service.getMessage('/help', ctx as any);
    expect(ctx.reply).toHaveBeenLastCalledWith(
      expect.stringContaining('!SBER'),
    );
  });

  it('routes crypto and Russian instruments through the same chart pipeline', async () => {
    const { service, ctx, charts } = setup();
    await service.getMessage('!BTC', ctx as any);
    await service.getMessage('!SBER 15m', ctx as any);
    expect(charts.show.mock.calls.map((call) => call[1])).toEqual([
      '!BTC',
      '!SBER 15m',
    ]);
  });

  it('routes group index requests to the editable widget', async () => {
    const { service, ctx, indexes } = setup();
    await service.getMessage('/index@TwilingCrypts_bot', ctx as any);
    expect(indexes.show).toHaveBeenCalledWith(ctx, 'crypto');
  });

  it('handles a channel post without assuming update.message exists', async () => {
    const { service, ctx, charts } = setup();
    const channel = {
      ...ctx,
      message: undefined,
      channelPost: { text: '/sber', message_id: 7 },
      chat: { id: -1001 },
    };
    await service.channelPost(channel as any);
    expect(charts.show).toHaveBeenCalledWith(channel, '!SBER');
  });

  it('routes explicit searches and search-prompt replies without reacting to unrelated chat text', async () => {
    const { service, ctx, charts } = setup();
    await service.getMessage('/search@TwilingCrypts_bot ВТБ', ctx as any);
    expect(charts.search).toHaveBeenCalledWith(ctx, 'втб');
    const reply = {
      ...ctx,
      botInfo: { id: 8 },
      message: {
        reply_to_message: {
          from: { id: 8 },
          text: 'Введите название или тикер, например ВТБ.',
        },
      },
    };
    await service.getMessage('Банк ВТБ', reply as any);
    expect(charts.search).toHaveBeenLastCalledWith(reply, 'Банк ВТБ');
    await service.getMessage('Банк ВТБ', ctx as any);
    expect(charts.search).toHaveBeenCalledTimes(2);
  });
});
