import {
  ChartTelegramService,
  parseChartRequest,
} from './chart-telegram.service';

describe('Instrument search and selection', () => {
  const instrument = {
    provider: 'tbank',
    market: 'share',
    ticker: 'VTBR',
    uid: 'vtbr',
    name: 'Банк ВТБ',
    currency: 'RUB',
    minPriceIncrement: 0.01,
  };

  function setup() {
    const charts = {
      resolve: jest.fn().mockResolvedValue(null),
      resolveExact: jest.fn().mockResolvedValue(instrument),
      search: jest.fn().mockResolvedValue([instrument]),
      get: jest.fn().mockResolvedValue({
        png: Buffer.from('png'),
        caption: 'VTBR',
        createdAt: 1,
        barTime: 1,
      }),
      warm: jest.fn(),
    };
    const posts = {
      current: jest.fn().mockReturnValue({}),
      markBotPost: jest.fn(),
      removeCommand: jest.fn(),
      photo: jest.fn(),
    };
    const ctx = {
      chat: { id: -1001 },
      botInfo: { id: 9 },
      message: { message_id: 3, message_thread_id: 7 },
      reply: jest.fn().mockResolvedValue({ message_id: 4 }),
      sendChatAction: jest.fn(),
      answerCbQuery: jest.fn(),
      telegram: { deleteMessage: jest.fn() },
    };
    return {
      charts,
      posts,
      ctx,
      service: new ChartTelegramService(charts as any, posts as any),
    };
  }

  it('accepts Cyrillic, names and timeframe suffixes while rejecting markup and oversized input', () => {
    expect(parseChartRequest('!ВТБ')).toEqual({
      ticker: 'ВТБ',
      timeframe: '1h',
    });
    expect(parseChartRequest('!Банк ВТБ 4ч')).toEqual({
      ticker: 'БАНК ВТБ',
      timeframe: '4h',
    });
    expect(parseChartRequest('!<b>VTB</b>')).toBeNull();
    expect(parseChartRequest('!' + 'a'.repeat(65))).toBeNull();
  });

  it('offers callback buttons for unknown tickers and removes the recognized command', async () => {
    const { charts, posts, ctx, service } = setup();
    await service.show(ctx as any, '!банк 15m');
    expect(charts.search).toHaveBeenCalledWith('БАНК');
    const options = ctx.reply.mock.calls[0][1];
    expect(options.message_thread_id).toBe(7);
    expect(options.reply_markup.inline_keyboard[0][0]).toMatchObject({
      callback_data: 'pick:tbank:share:VTBR:15m',
    });
    expect(
      Buffer.byteLength(
        options.reply_markup.inline_keyboard[0][0].callback_data,
      ),
    ).toBeLessThanOrEqual(64);
    expect(posts.removeCommand).toHaveBeenCalledWith(ctx);
  });

  it('explicit search offers choices even when an exact instrument is available', async () => {
    const { charts, ctx, service } = setup();
    charts.resolve.mockResolvedValue(instrument);
    await service.search(ctx as any, 'ВТБ');
    expect(charts.resolve).not.toHaveBeenCalled();
    expect(charts.search).toHaveBeenCalledWith('ВТБ');
    expect(charts.get).not.toHaveBeenCalled();
  });

  it('opens the chosen provider and timeframe, then removes only the bot picker', async () => {
    const { charts, ctx, service } = setup();
    const callback = {
      ...ctx,
      message: undefined,
      callbackQuery: {
        data: 'pick:tbank:share:VTBR:4h',
        message: {
          message_id: 4,
          chat: ctx.chat,
          from: { id: 9 },
          message_thread_id: 7,
        },
      },
    };
    await service.pickInstrument(callback as any);
    expect(charts.resolveExact).toHaveBeenCalledWith('tbank', 'share', 'VTBR');
    expect(charts.get).toHaveBeenCalledWith(instrument, '4h');
    expect(ctx.telegram.deleteMessage).toHaveBeenCalledWith(-1001, 4);
  });

  it('does not publish an older search result after a newer request', async () => {
    const { charts, ctx, service } = setup();
    let finish: (value: any) => void;
    charts.search.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const old = service.search(ctx as any, 'банк');
    await Promise.resolve();
    await service.search(ctx as any, 'Сбер');
    finish([instrument]);
    await old;
    expect(ctx.reply).toHaveBeenCalledTimes(1);
  });

  it('opens a stock from the index without deleting the index post', async () => {
    const { charts, ctx, service } = setup();
    const callback = {
      ...ctx,
      message: undefined,
      callbackQuery: {
        data: 'quote:tbank:share:VTBR:1h',
        message: { message_id: 4, chat: ctx.chat, from: { id: 9 } },
      },
    };
    await service.pickInstrument(callback as any);
    expect(charts.resolveExact).toHaveBeenCalledWith('tbank', 'share', 'VTBR');
    expect(charts.get).toHaveBeenCalledWith(instrument, '1h');
    expect(ctx.telegram.deleteMessage).not.toHaveBeenCalled();
  });

  it('accepts a channel callback when Telegram omits the sender of the channel post', async () => {
    const { charts, ctx, service } = setup();
    await service.pickInstrument({
      ...ctx,
      message: undefined,
      callbackQuery: {
        data: 'quote:tbank:share:VTBR:1h',
        message: { message_id: 4, chat: { id: -1001, type: 'channel' } },
      },
    } as any);
    expect(charts.resolveExact).toHaveBeenCalledWith('tbank', 'share', 'VTBR');
  });

  it('cleans up a clicked obsolete chart instead of starting another tracking', async () => {
    const { charts, ctx, posts, service } = setup();
    posts.current.mockReturnValue({ chart: { messageId: 10, revision: 1 } });
    (posts as any).discardOldChart = jest.fn().mockResolvedValue(true);
    const callback = {
      ...ctx,
      message: undefined,
      callbackQuery: {
        data: 'chart:tbank:share:VTBR:1h',
        message: {
          message_id: 4,
          chat: ctx.chat,
          from: { id: 9 },
          photo: [{}],
        },
      },
    };
    await service.changeTimeframe(callback as any);
    expect((posts as any).discardOldChart).toHaveBeenCalledWith(callback);
    expect(charts.get).not.toHaveBeenCalled();
    expect(ctx.answerCbQuery).toHaveBeenCalledWith(
      expect.stringContaining('Старый график удалён'),
    );
  });
});
