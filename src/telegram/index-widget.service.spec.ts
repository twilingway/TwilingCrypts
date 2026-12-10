import { IndexWidgetService } from './index-widget.service';

describe('IndexWidgetService', () => {
  function setup() {
    const state = {
      messageId: 50,
      paused: false,
      lastText: 'previous quote',
      kind: 'crypto' as 'crypto' | 'moex' | 'imoex',
    };
    const tasks = {
      currencyCoinmarketcap: [
        {
          symbol: 'BTC',
          quote: { USD: { price: 999, percent_change_24h: '99' } },
        },
        {
          symbol: 'USDT',
          quote: { USD: { price: 1, percent_change_24h: '0' } },
        },
        {
          symbol: 'MISSING',
          quote: { USD: { price: 100, percent_change_24h: '2' } },
        },
      ],
    };
    const bybit = {
      resolve: jest
        .fn()
        .mockImplementation(async (symbol) =>
          symbol === 'BTCUSDT' ? { market: 'spot', currency: 'USDT' } : null,
        ),
      quote: jest.fn().mockResolvedValue({
        price: 123.45,
        time: Math.floor(Date.now() / 1000),
        changePercent24h: 2.5,
      }),
    };
    const posts = {
      removeCommand: jest.fn().mockResolvedValue(true),
      text: jest.fn().mockImplementation(async (_ctx, text, options) => {
        state.lastText = text;
        state.kind = options?.__indexKind || state.kind;
      }),
      current: jest.fn().mockImplementation(() => ({ index: { ...state } })),
      activeIndexes: jest
        .fn()
        .mockImplementation(() =>
          state.paused
            ? []
            : [{ chatId: 1, threadId: 2, messageId: 50, kind: state.kind }],
        ),
      setIndexPaused: jest.fn().mockImplementation(async (_chat, paused) => {
        state.paused = paused;
      }),
    };
    const bot = { telegram: {} };
    const moex = {
      getTop10: jest.fn().mockResolvedValue([
        {
          ticker: 'GAZP',
          name: 'Gazprom',
          price: 123.45,
          changePercent: -1,
          capitalization: 10,
          time: '12:30:00',
        },
        {
          ticker: 'SBER',
          name: 'Sber',
          price: 321,
          changePercent: 2,
          capitalization: 100,
          time: '12:30:00',
        },
      ]),
      getIndex: jest.fn().mockResolvedValue({
        ticker: 'IMOEX',
        name: 'Moscow index',
        price: 2888.5,
        changePercent: -0.5,
        time: '12:30:00',
        delayed: true,
      }),
    };
    const tbank = {
      enabled: true,
      resolve: jest.fn().mockImplementation(async (ticker) => ({
        provider: 'tbank',
        market: 'share',
        ticker,
        uid: ticker,
        name: ticker,
        currency: 'RUB',
        minPriceIncrement: 0.01,
      })),
      quoteMany: jest.fn().mockImplementation(
        async (instruments) =>
          new Map(
            instruments.map((item) => {
              const price = item.ticker === 'SBER' ? 321 : 123.45;
              return [
                item.uid,
                {
                  price,
                  time: Date.now() / 1000,
                  previousClose: price / (item.ticker === 'SBER' ? 1.02 : 0.99),
                },
              ];
            }),
          ),
      ),
    };
    const service = new IndexWidgetService(
      tasks as any,
      bybit as any,
      posts as any,
      bot as any,
      moex as any,
      tbank as any,
    );
    const ctx = { chat: { id: 1 }, message: { message_thread_id: 2 } };
    return { service, state, tasks, bybit, posts, moex, tbank, ctx };
  }

  it('preserves the compact HTML table with Bybit first and real CMC fallback', async () => {
    const { service, posts, bybit, ctx } = setup();
    await service.show(ctx);
    const text = posts.text.mock.calls[0][1];
    expect(text).toMatch(/^<b>Coin    Price        24h%<\/b>\n/);
    expect(text).toMatch(/<code>BTC +\$123\.45 +\+2\.50%<\/code>/);
    expect(text).toMatch(/<code>USDT +\$1\.00 +0\.00%<\/code>/);
    expect(text).toMatch(/<code>MISSING\$100\.00 +\+2\.00%<\/code>/);
    expect(text).not.toMatch(/Bybit|CoinMarketCap|UTC|INDEX|Рейтинг/);
    expect(posts.text.mock.calls[0][2].parse_mode).toBe('HTML');
    expect(text).not.toContain('999');
    expect(bybit.resolve).not.toHaveBeenCalledWith('USDTUSDT');
    expect(posts.setIndexPaused).toHaveBeenCalledWith(1, false, 2);
    expect(
      posts.text.mock.calls[0][2].reply_markup.inline_keyboard[0][0]
        .callback_data,
    ).toBe('index:pause');
  });

  it('acknowledges and toggles only the stored index callback', async () => {
    const { service, posts, ctx } = setup();
    const callback = {
      ...ctx,
      answerCbQuery: jest.fn().mockResolvedValue(true),
      callbackQuery: {
        data: 'index:pause',
        message: { message_id: 49, message_thread_id: 2 },
      },
    };
    await service.toggle(callback);
    expect(callback.answerCbQuery).toHaveBeenCalledTimes(1);
    expect(posts.setIndexPaused).not.toHaveBeenCalled();
    callback.callbackQuery.message.message_id = 50;
    await service.toggle(callback);
    expect(posts.setIndexPaused).toHaveBeenCalledWith(1, true, 2);
    expect(posts.text.mock.calls[0][2]).toMatchObject({
      __reuseExisting: true,
    });
    expect(
      posts.text.mock.calls[0][2].reply_markup.inline_keyboard[0][0]
        .callback_data,
    ).toBe('index:resume');
    callback.callbackQuery.data = 'index:resume';
    await service.toggle(callback);
    expect(posts.setIndexPaused).toHaveBeenLastCalledWith(1, false, 2);
  });

  it('refreshes existing unpaused posts every 30 seconds, skips identical text and stops on destroy', async () => {
    jest.useFakeTimers();
    const { service, posts, state } = setup();
    try {
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(30_000);
      expect(posts.text).toHaveBeenCalledTimes(1);
      expect(posts.text.mock.calls[0][0]).toMatchObject({
        chat: { id: 1 },
        threadId: 2,
      });
      await (service as any).refresh();
      expect(posts.text).toHaveBeenCalledTimes(1);
      state.paused = true;
      await jest.advanceTimersByTimeAsync(30_000);
      expect(posts.text).toHaveBeenCalledTimes(1);
      state.paused = false;
      service.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(posts.text).toHaveBeenCalledTimes(1);
    } finally {
      service.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('prevents overlapping background work and preserves entries when the quote feed fails', async () => {
    const { service, bybit, posts } = setup();
    let finish: (value: any) => void;
    bybit.quote.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = (service as any).refresh();
    await Promise.resolve();
    await (service as any).refresh();
    expect(bybit.quote).toHaveBeenCalledTimes(1);
    finish({ price: 10, time: Math.floor(Date.now() / 1000) });
    await first;
    expect(posts.text).toHaveBeenCalledTimes(1);
    expect(posts.text.mock.calls[0][1]).toMatch(/BTC +\$10\.00 +\+99\.00%/);
  });

  it('shares in-flight prices and reuses a RAM snapshot for concurrent index requests', async () => {
    jest.useFakeTimers();
    const { service, bybit, ctx } = setup();
    try {
      await Promise.all(Array.from({ length: 100 }, () => service.show(ctx)));
      expect(bybit.quote).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(9999);
      await service.show(ctx);
      expect(bybit.quote).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      await service.show(ctx);
      expect(bybit.quote).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not edit unchanged prices just to advance timestamps and pauses a blocked chat', async () => {
    jest.useFakeTimers();
    const { service, posts, bybit } = setup();
    try {
      await (service as any).refresh();
      expect(posts.text).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(30_000);
      await (service as any).refresh();
      expect(posts.text).toHaveBeenCalledTimes(1);
      bybit.quote.mockResolvedValue({
        price: 200,
        time: Math.floor(Date.now() / 1000),
        changePercent24h: 2.5,
      });
      posts.text.mockRejectedValueOnce(
        Object.assign(new Error('Telegram post update failed'), {
          telegramCode: 403,
        }),
      );
      await jest.advanceTimersByTimeAsync(30_000);
      await (service as any).refresh();
      expect(posts.setIndexPaused).toHaveBeenCalledWith(1, true, 2);
      await jest.advanceTimersByTimeAsync(30_000);
      await (service as any).refresh();
      expect(posts.text).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps MOEX and IMOEX snapshots separate and preserves the selected kind on pause and refresh', async () => {
    const { service, posts, bybit, moex, state, ctx } = setup();
    await service.show(ctx, 'moex');
    let text = posts.text.mock.calls[0][1];
    expect(text).toMatch(/^<pre>Акция +Цена ₽ +День%\n/);
    expect(text.indexOf('SBER')).toBeLessThan(text.indexOf('GAZP'));
    expect(text).toMatch(/SBER +321\.00 +\+2\.00%/);
    expect(text).toContain('Котировки: Т-Банк');
    const lines = /<pre>([\s\S]*?)<\/pre>/.exec(text)[1].split('\n');
    expect(new Set(lines.map((line) => line.indexOf('%'))).size).toBe(1);
    const buttons = posts.text.mock.calls[0][2].reply_markup.inline_keyboard;
    expect(buttons[0]).toEqual([
      { text: 'SBER', callback_data: 'quote:tbank:share:SBER:1h' },
      { text: 'GAZP', callback_data: 'quote:tbank:share:GAZP:1h' },
    ]);
    expect(buttons.flat().map((button) => button.text)).not.toContain('MOEX');
    expect(buttons[buttons.length - 1][0].callback_data).toBe('index:pause');
    expect(text).not.toContain('capitalization');
    expect(bybit.quote).not.toHaveBeenCalled();
    state.lastText = 'outdated shares';
    await (service as any).refresh();
    expect(posts.text).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.stringContaining('SBER'),
      expect.objectContaining({ __indexKind: 'moex', __activeIndexOnly: true }),
    );
    await service.toggle({
      ...ctx,
      answerCbQuery: jest.fn().mockResolvedValue(true),
      callbackQuery: {
        data: 'index:pause',
        message: { message_id: 50, message_thread_id: 2 },
      },
    });
    expect(posts.text.mock.calls[2][2].__indexKind).toBe('moex');
    expect(posts.text.mock.calls[2][2].reply_markup.inline_keyboard[0]).toEqual(
      buttons[0],
    );
    await service.show(ctx, 'imoex');
    text = posts.text.mock.calls[3][1];
    expect(text).toContain('<b>IMOEX</b> 2888.50 п.  -0.50%');
    expect(text).toContain('MOEX · 12:30:00 · данные с задержкой');
    expect(moex.getTop10).toHaveBeenCalledTimes(1);
    expect(moex.getIndex).toHaveBeenCalledTimes(1);
    await service.show(ctx);
    expect(posts.text).toHaveBeenLastCalledWith(
      ctx,
      expect.stringContaining('<b>Coin    Price        24h%</b>'),
      expect.objectContaining({ __indexKind: 'crypto' }),
    );
    expect(posts.removeCommand).toHaveBeenCalledTimes(3);
  });

  it('formats sub-dollar prices up to eight digits without grouping and refreshes a changed last row', async () => {
    jest.useFakeTimers();
    const { service, posts, tasks, ctx } = setup();
    try {
      tasks.currencyCoinmarketcap[1].quote.USD.price = 0.99912345;
      await service.show(ctx);
      expect(posts.text.mock.calls[0][1]).toContain('$0.99912345');
      await jest.advanceTimersByTimeAsync(30_000);
      tasks.currencyCoinmarketcap[2].quote.USD.price = 101;
      await (service as any).refresh();
      expect(posts.text).toHaveBeenCalledTimes(2);
      expect(posts.text.mock.calls[1][1]).toContain('MISSING$101.00');
    } finally {
      jest.useRealTimers();
    }
  });

  it('lets the latest requested kind win when an earlier crypto request finishes after MOEX', async () => {
    const { service, bybit, posts, ctx, state } = setup();
    let finish: (value: any) => void;
    bybit.quote.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const older = service.show(ctx, 'crypto');
    await Promise.resolve();
    await service.show(ctx, 'moex');
    finish({
      price: 100,
      changePercent24h: 2,
      time: Math.floor(Date.now() / 1000),
    });
    await older;
    expect(posts.text).toHaveBeenCalledTimes(1);
    expect(posts.text.mock.calls[0][1]).toContain('SBER');
    expect(posts.text.mock.calls[0][2].__isCurrent).toEqual(
      expect.any(Function),
    );
    expect(state.kind).toBe('moex');
    expect(posts.removeCommand).toHaveBeenCalledTimes(2);
    expect((service as any).latestShows.size).toBe(0);
  });

  it('ignores a stale kind request failure after a newer kind has already completed', async () => {
    const { service, moex, posts, ctx } = setup();
    let rejectOlder: (error: Error) => void;
    moex.getTop10.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectOlder = reject;
        }),
    );
    const older = service.show(ctx, 'moex');
    await service.show(ctx, 'crypto');
    rejectOlder(new Error('older MOEX request failed'));
    await expect(older).resolves.toBeUndefined();
    expect(posts.text).toHaveBeenCalledTimes(1);
    expect(posts.text.mock.calls[0][1]).toContain(
      '<b>Coin    Price        24h%</b>',
    );
    expect(posts.removeCommand).toHaveBeenCalledTimes(2);
  });

  it('uses MOEX only for capitalization ranking and TBank for current prices and day changes', async () => {
    jest.useFakeTimers();
    const { service, ctx, moex, tbank, posts, state } = setup();
    try {
      moex.getTop10.mockResolvedValue([
        {
          ticker: 'SBER',
          name: 'Sber',
          capitalization: 100,
          price: 999,
          changePercent: 99,
          time: 'old',
        },
        {
          ticker: 'GAZP',
          name: 'Gazprom',
          capitalization: 10,
          price: 888,
          changePercent: 88,
          time: 'old',
        },
      ]);
      await service.show(ctx, 'moex');
      const text = posts.text.mock.calls[0][1];
      expect(text).toMatch(/SBER +321\.00 +\+2\.00%/);
      expect(text).not.toMatch(/999|888|99\.00%|задержк/);
      expect(tbank.quoteMany).toHaveBeenCalledTimes(1);
      expect(tbank.quoteMany.mock.calls[0][0]).toHaveLength(2);
      state.lastText = 'outdated';
      await jest.advanceTimersByTimeAsync(30_000);
      await (service as any).refresh();
      expect(tbank.resolve).toHaveBeenCalledTimes(2);
      expect(tbank.quoteMany).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not silently replace unavailable TBank quotes with delayed ISS prices', async () => {
    const { service, ctx, tbank, posts } = setup();
    tbank.quoteMany.mockResolvedValue(new Map());
    await expect(service.show(ctx, 'moex')).rejects.toThrow(
      'TBank quotes are unavailable',
    );
    expect(posts.text).not.toHaveBeenCalled();
  });
});
