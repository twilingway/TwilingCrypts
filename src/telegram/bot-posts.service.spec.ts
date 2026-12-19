import { BotPostsService } from './bot-posts.service';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import { RamPostState } from './ram-post-state';

describe('BotPostsService', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  function context() {
    let id = 100;
    return {
      chat: { id: -10 },
      message: { message_id: 102, message_thread_id: 3 },
      telegram: {
        sendMessage: jest
          .fn()
          .mockImplementation(async () => ({ message_id: ++id })),
        sendPhoto: jest
          .fn()
          .mockImplementation(async () => ({ message_id: ++id })),
        editMessageText: jest.fn().mockResolvedValue(true),
        editMessageMedia: jest.fn().mockResolvedValue(true),
        deleteMessage: jest.fn().mockResolvedValue(true),
        editMessageReplyMarkup: jest.fn().mockResolvedValue(true),
      },
    };
  }

  it('edits the known last post; an intervening bot post replaces only the old slot', async () => {
    const service = new BotPostsService();
    const ctx = context();
    await service.text(ctx, 'index');
    await service.text(ctx, 'new index');
    expect(ctx.telegram.editMessageText).toHaveBeenCalledWith(
      -10,
      101,
      undefined,
      'new index',
      {},
    );
    await service.photo(ctx, Buffer.from('png'));
    await service.text(ctx, 'latest index');
    expect(ctx.telegram.deleteMessage).toHaveBeenCalledTimes(1);
    expect(ctx.telegram.deleteMessage).toHaveBeenCalledWith(-10, 101);
    expect(ctx.telegram.deleteMessage).not.toHaveBeenCalledWith(-10, 7);
    expect(service.current(-10, 3)).toMatchObject({
      index: { messageId: 103 },
      chart: { messageId: 102 },
    });
    expect(ctx.telegram.sendMessage).toHaveBeenLastCalledWith(
      -10,
      'latest index',
      { message_thread_id: 3 },
    );
  });

  it('treats 400 not-modified as success and replaces a deleted message', async () => {
    const service = new BotPostsService();
    const ctx = context();
    await service.text(ctx, 'index');
    ctx.telegram.editMessageText.mockRejectedValueOnce({
      response: {
        error_code: 400,
        description: 'Bad Request: message is not modified',
      },
    });
    await service.text(ctx, 'index');
    expect(ctx.telegram.sendMessage).toHaveBeenCalledTimes(1);
    ctx.telegram.editMessageText.mockRejectedValueOnce({
      response: {
        error_code: 400,
        description: 'Bad Request: message to edit not found',
      },
    });
    await service.text(ctx, 'replacement');
    expect(ctx.telegram.sendMessage).toHaveBeenCalledTimes(2);
    expect(ctx.telegram.deleteMessage).toHaveBeenCalledWith(-10, 101);
  });

  it('does not send duplicates on network or rate-limit errors and sanitizes errors', async () => {
    const service = new BotPostsService();
    const ctx = context();
    await service.text(ctx, 'index');
    ctx.telegram.editMessageText.mockRejectedValue(
      new Error('https://api.telegram.org/botSECRET'),
    );
    await expect(service.text(ctx, 'changed')).rejects.toThrow(
      'Telegram post update failed',
    );
    expect(ctx.telegram.sendMessage).toHaveBeenCalledTimes(1);
    expect(ctx.telegram.deleteMessage).not.toHaveBeenCalled();
  });

  it('keeps independent thread slots only in this instance and starts empty after restart', async () => {
    const service = new BotPostsService();
    const ctx = context();
    await service.text(ctx, 'index');
    await service.setIndexPaused(-10, true, 3);
    await service.photo(ctx, Buffer.from('private image'));
    const second = { ...ctx, message: { message_thread_id: 4, message_id: 8 } };
    await service.text(second, 'other thread');
    expect(service.current(-10, 3)).toMatchObject({
      index: { messageId: 101, paused: true },
      chart: { messageId: 102 },
    });
    expect(service.activeIndexes()).toEqual([
      { chatId: -10, threadId: 4, messageId: 103, kind: 'crypto' },
    ]);
    const restarted = new BotPostsService();
    expect(restarted.current(-10, 3)).toEqual({});
    expect(restarted.activeIndexes()).toEqual([]);
  });

  it('serializes competing commands and edits a photo with its keyboard outside media', async () => {
    const service = new BotPostsService();
    const ctx = context();
    await Promise.all([
      service.photo(ctx, Buffer.from('a')),
      service.photo(ctx, Buffer.from('b'), {
        caption: 'chart',
        reply_markup: { inline_keyboard: [] },
      }),
    ]);
    expect(ctx.telegram.sendPhoto).toHaveBeenCalledTimes(1);
    expect(ctx.telegram.editMessageMedia).toHaveBeenCalledWith(
      -10,
      101,
      undefined,
      {
        type: 'photo',
        media: expect.objectContaining({ source: Buffer.from('b') }),
        caption: 'chart',
      },
      { reply_markup: { inline_keyboard: [] } },
    );
  });

  it('rejects a delayed callback from the previous instrument even when its message id is reused', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService();
    const ctx = context();
    await service.photo(ctx, Buffer.from('BTC'));
    const old = service.current(-10, 3).chart;
    expect(old.revision).toBe(1);
    const replacement = service.photo(ctx, Buffer.from('ETH'));
    await jest.advanceTimersByTimeAsync(140);
    await replacement;
    const latest = service.current(-10, 3).chart;
    expect(latest).toEqual({
      messageId: old.messageId,
      revision: 2,
      paused: false,
    });
    expect(
      await service.updateChart(
        ctx,
        Buffer.from('BTC 1h'),
        {},
        old,
        () => true,
      ),
    ).toBe(false);
    const valid = service.updateChart(
      ctx,
      Buffer.from('ETH 1h'),
      {},
      latest,
      () => true,
    );
    await jest.advanceTimersByTimeAsync(140);
    expect(await valid).toBe(true);
    expect(service.current(-10, 3).chart.revision).toBe(2);
    expect(ctx.telegram.editMessageMedia).toHaveBeenCalledTimes(2);
    expect(ctx.telegram.sendPhoto).toHaveBeenCalledTimes(1);
  });

  it('checks callback freshness again after waiting for the global rate queue', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService();
    const ctx = context();
    await service.photo(ctx, Buffer.from('BTC'));
    let active = true;
    const callback = service.updateChart(
      ctx,
      Buffer.from('BTC 1h'),
      {},
      service.current(-10, 3).chart,
      () => active,
    );
    await jest.advanceTimersByTimeAsync(0);
    active = false;
    await jest.advanceTimersByTimeAsync(140);
    expect(await callback).toBe(false);
    expect(ctx.telegram.editMessageMedia).not.toHaveBeenCalled();
  });

  it('flags only a stalled queue and clears it when work resumes', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService();
    const ctx = context();
    let finish: () => void;
    ctx.telegram.sendMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ message_id: 1 });
        }),
    );
    await jest.advanceTimersByTimeAsync(120_000);
    expect(service.stats().telegramQueueStalled).toBe(false);
    const hung = service.text(ctx, 'first');
    await jest.advanceTimersByTimeAsync(59_999);
    expect(service.stats().telegramQueueStalled).toBe(false);
    const next = service.text({ ...ctx, chat: { id: -11 } }, 'next');
    await jest.advanceTimersByTimeAsync(1);
    expect(service.stats()).toMatchObject({
      queuedTelegramOperations: 2,
      telegramQueueStalled: true,
      telegramQueueIdleMs: 60_000,
    });
    finish();
    await Promise.all([hung, next]);
    expect(service.stats()).toMatchObject({
      queuedTelegramOperations: 0,
      telegramQueueStalled: false,
      telegramQueueIdleMs: 0,
    });
  });

  it('excludes Telegram flood control from stall time', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService();
    const ctx = context();
    ctx.telegram.sendPhoto.mockRejectedValueOnce({
      response: { error_code: 429, parameters: { retry_after: 120 } },
    });
    const sent = service.photo(ctx, Buffer.from('chart'));
    await jest.advanceTimersByTimeAsync(90_000);
    expect(service.stats()).toMatchObject({
      telegramQueueStalled: false,
      telegramRetryAfterMs: 30_000,
      telegramQueueIdleMs: 0,
    });
    await jest.advanceTimersByTimeAsync(30_000);
    await sent;
    expect(service.stats().telegramRetryAfterMs).toBe(0);
  });

  it('honors Telegram retry_after globally and retries only once', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService();
    const ctx = context();
    ctx.telegram.sendPhoto.mockRejectedValueOnce({
      response: { error_code: 429, parameters: { retry_after: 2 } },
    });
    const first = service.photo(ctx, Buffer.from('BTC'));
    const second = service.photo(
      { ...ctx, chat: { id: -11 } },
      Buffer.from('ETH'),
    );
    await jest.advanceTimersByTimeAsync(1999);
    expect(ctx.telegram.sendPhoto).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(ctx.telegram.sendPhoto).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(140);
    await Promise.all([first, second]);
    expect(ctx.telegram.sendPhoto).toHaveBeenCalledTimes(3);

    ctx.telegram.editMessageMedia.mockRejectedValue({
      response: { error_code: 429, parameters: { retry_after: 1 } },
    });
    const failed = service.updateChart(
      ctx,
      Buffer.from('BTC 1h'),
      {},
      service.current(-10, 3).chart,
      () => true,
    );
    const assertion = expect(failed).rejects.toMatchObject({
      message: 'Telegram chart update failed',
      telegramCode: 429,
    });
    await jest.advanceTimersByTimeAsync(1140);
    await assertion;
    expect(ctx.telegram.editMessageMedia).toHaveBeenCalledTimes(2);
  });

  it('stores chart metadata in RAM and updates timeframe metadata without changing the generation', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService();
    const ctx = context();
    const instrument = {
      provider: 'bybit',
      market: 'spot',
      ticker: 'BTCUSDT',
      uid: 'BTCUSDT',
      name: 'BTC',
      currency: 'USDT',
      minPriceIncrement: 0.01,
    };
    await service.photo(ctx, Buffer.from('BTC'), {
      __chartMeta: {
        instrument,
        timeframe: '5m',
        imageCreatedAt: 1000,
        barTime: 500,
      },
    });
    expect(ctx.telegram.sendPhoto.mock.calls[0][2]).not.toHaveProperty(
      '__chartMeta',
    );
    const expected = service.current(-10, 3).chart;
    const updated = service.updateChart(
      ctx,
      Buffer.from('BTC 1h'),
      { __chartMeta: { timeframe: '1h', imageCreatedAt: 2000, barTime: 600 } },
      expected,
      () => true,
    );
    await jest.advanceTimersByTimeAsync(140);
    expect(await updated).toBe(true);
    expect(service.listCharts()[0]).toMatchObject({
      chatId: -10,
      threadId: 3,
      revision: 1,
      instrument,
      timeframe: '1h',
      imageCreatedAt: 2000,
      barTime: 600,
      paused: false,
    });
    expect(ctx.telegram.editMessageMedia.mock.calls[0][3]).not.toHaveProperty(
      '__chartMeta',
    );
    await service.setChartPaused(-10, true, 3);
    expect(service.listCharts()[0].paused).toBe(true);
    const next = service.photo(ctx, Buffer.from('ETH'), {
      __chartMeta: {
        instrument: { ...instrument, ticker: 'ETHUSDT' },
        timeframe: '15m',
        imageCreatedAt: 3000,
      },
    });
    await jest.advanceTimersByTimeAsync(140);
    await next;
    expect(service.current(-10, 3).chart).toMatchObject({
      revision: 2,
      paused: false,
      instrument: { ticker: 'ETHUSDT' },
      timeframe: '15m',
    });
  });

  it('reuses a post only while commands stay adjacent and deletes only an explicitly requested command', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService();
    const ctx = context();
    await service.photo(ctx, Buffer.from('first'));
    const removed = service.removeCommand(ctx);
    await jest.advanceTimersByTimeAsync(140);
    expect(await removed).toBe(true);
    expect(ctx.telegram.deleteMessage).toHaveBeenCalledWith(-10, 102);
    ctx.message.message_id = 103;
    const adjacent = service.photo(ctx, Buffer.from('second'));
    await jest.advanceTimersByTimeAsync(140);
    await adjacent;
    expect(ctx.telegram.editMessageMedia).toHaveBeenCalledTimes(1);
    ctx.message.message_id = 110;
    const separated = service.photo(ctx, Buffer.from('third'));
    await jest.advanceTimersByTimeAsync(280);
    await separated;
    expect(ctx.telegram.sendPhoto).toHaveBeenCalledTimes(2);
    expect(ctx.telegram.deleteMessage).toHaveBeenLastCalledWith(-10, 101);
    expect(ctx.telegram.deleteMessage).not.toHaveBeenCalledWith(-10, 110);
    ctx.telegram.deleteMessage.mockRejectedValueOnce({
      response: { error_code: 403 },
    });
    const failed = service.removeCommand(ctx);
    await jest.advanceTimersByTimeAsync(140);
    expect(await failed).toBe(false);
    expect(service.current(-10, 3).latestDeletedCommandId).toBe(102);
  });

  it('tracks the active index kind and strips internal kind options from Telegram', async () => {
    const service = new BotPostsService();
    const ctx = context();
    await service.text(ctx, 'MOEX shares', { __indexKind: 'moex' });
    expect(service.current(-10, 3).index.kind).toBe('moex');
    expect(service.activeIndexes()[0]).toMatchObject({ kind: 'moex' });
    expect(ctx.telegram.sendMessage).toHaveBeenCalledWith(-10, 'MOEX shares', {
      message_thread_id: 3,
    });
    await service.text(ctx, 'stale crypto refresh', {
      __indexKind: 'crypto',
      __activeIndexOnly: true,
      __reuseExisting: true,
    });
    expect(ctx.telegram.editMessageText).not.toHaveBeenCalled();
    expect(service.current(-10, 3).index.kind).toBe('moex');
  });

  it('rechecks the publication guard inside the serial rate queue before making an API call', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService();
    const ctx = context();
    await service.text(ctx, 'initial crypto');
    let active = true;
    const old = service.text(ctx, 'stale crypto', {
      __isCurrent: () => active,
    });
    await jest.advanceTimersByTimeAsync(0);
    active = false;
    const latest = service.text(ctx, 'latest MOEX', {
      __indexKind: 'moex',
      __isCurrent: () => true,
    });
    await jest.advanceTimersByTimeAsync(280);
    await Promise.all([old, latest]);
    expect(ctx.telegram.editMessageText).toHaveBeenCalledTimes(1);
    expect(ctx.telegram.editMessageText).toHaveBeenCalledWith(
      -10,
      101,
      undefined,
      'latest MOEX',
      {},
    );
    expect(service.current(-10, 3).index).toMatchObject({
      kind: 'moex',
      lastText: 'latest MOEX',
    });
  });

  it('limits active chats, pauses both old slots, queues resume buttons and resumes with LRU eviction', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService(
      new ConfigService({ AUTO_UPDATE_MAX_CHATS: '2' }),
    );
    const first = context();
    const second = { ...first, chat: { id: -20 } };
    const third = { ...first, chat: { id: -30 } };
    await service.text(first, 'first');
    const chart = service.photo(first, Buffer.from('chart'), {
      __chartMeta: {
        instrument: {
          provider: 'bybit',
          market: 'spot',
          ticker: 'BTCUSDT',
          uid: 'BTCUSDT',
          name: 'BTC',
          currency: 'USDT',
          minPriceIncrement: 0.01,
        },
        timeframe: '5m',
      },
    });
    await jest.advanceTimersByTimeAsync(140);
    await chart;
    const next = service.text(second, 'second');
    await jest.advanceTimersByTimeAsync(140);
    await next;
    const newest = service.text(third, 'third');
    await jest.advanceTimersByTimeAsync(140);
    await newest;
    expect(service.current(-10, 3)).toMatchObject({
      index: { paused: true },
      chart: { paused: true },
    });
    expect(service.stats()).toMatchObject({
      trackedChats: 3,
      activeChats: 2,
      activeIndexes: 2,
      activeCharts: 0,
      maxTrackedChats: 1000,
      maxActiveChats: 2,
    });
    expect(service.stats().queuedTelegramOperations).toBeGreaterThan(0);
    const staleBackground = await service.updateChart(
      first,
      Buffer.from('background'),
      { __background: true },
      service.current(-10, 3).chart,
      () => true,
    );
    expect(staleBackground).toBe(false);
    await jest.advanceTimersByTimeAsync(280);
    expect(first.telegram.editMessageReplyMarkup).toHaveBeenCalledTimes(2);
    expect(
      first.telegram.editMessageReplyMarkup.mock.calls[0][3]
        .inline_keyboard[0][0].callback_data,
    ).toBe('index:resume');
    const chartKeyboard =
      first.telegram.editMessageReplyMarkup.mock.calls[1][3].inline_keyboard;
    expect(chartKeyboard[0][0].callback_data).toBe(
      'chart:bybit:spot:BTCUSDT:5m',
    );
    expect(chartKeyboard[1][0].callback_data).toBe('chart:resume');
    await service.setChartPaused(-10, false, 3);
    expect(service.current(-20, 3).index.paused).toBe(true);
    expect(service.current(-10, 3).chart.paused).toBe(false);
    expect(service.current(-30, 3).index.paused).toBe(false);
    await jest.advanceTimersByTimeAsync(140);
    expect(service.stats().queuedTelegramOperations).toBe(0);
    expect(service.stats().activeChats).toBe(2);
    expect(Object.keys(service.stats())).not.toContain('chatId');
  });

  it('counts all group threads as one active chat and keeps pause state if a queued UI edit fails', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService(
      new ConfigService({ AUTO_UPDATE_MAX_CHATS: '1' }),
    );
    const first = context();
    await service.text(first, 'thread three');
    const thread = service.photo(
      { ...first, message: { ...first.message, message_thread_id: 4 } },
      Buffer.from('thread four'),
    );
    await jest.advanceTimersByTimeAsync(140);
    await thread;
    expect(service.stats()).toMatchObject({
      trackedChats: 1,
      activeChats: 1,
      activeIndexes: 1,
      activeCharts: 1,
    });
    first.telegram.editMessageReplyMarkup.mockRejectedValue(
      new Error('private API failure'),
    );
    const next = service.text({ ...first, chat: { id: -20 } }, 'other chat');
    await jest.advanceTimersByTimeAsync(420);
    await next;
    expect(service.current(-10, 3).index.paused).toBe(true);
    expect(service.current(-10, 4).chart.paused).toBe(true);
    expect(service.stats()).toMatchObject({
      activeChats: 1,
      queuedTelegramOperations: 0,
    });
  });

  it('does not refresh user recency from background charts and never sends internal background flags', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService(
      new ConfigService({ AUTO_UPDATE_MAX_CHATS: '2' }),
    );
    const first = context();
    await service.photo(first, Buffer.from('first'));
    const second = service.text({ ...first, chat: { id: -20 } }, 'second');
    await jest.advanceTimersByTimeAsync(140);
    await second;
    const background = service.updateChart(
      first,
      Buffer.from('background'),
      { __background: true },
      service.current(-10, 3).chart,
      () => true,
    );
    await jest.advanceTimersByTimeAsync(140);
    expect(await background).toBe(true);
    expect(first.telegram.editMessageMedia.mock.calls[0][3]).not.toHaveProperty(
      '__background',
    );
    const third = service.text({ ...first, chat: { id: -30 } }, 'third');
    await jest.advanceTimersByTimeAsync(280);
    await third;
    expect(service.current(-10, 3).chart.paused).toBe(true);
    expect(service.current(-20, 3).index.paused).toBe(false);
  });

  it('defaults to 100 active chats and validates an optional integer configuration', () => {
    expect(new BotPostsService().stats().maxActiveChats).toBe(100);
    for (const invalid of ['0', '-1', '1001', '1.5', 'Infinity', 'invalid']) {
      expect(
        new BotPostsService(
          new ConfigService({ AUTO_UPDATE_MAX_CHATS: invalid }),
        ).stats().maxActiveChats,
      ).toBe(100);
    }
    expect(
      new BotPostsService(
        new ConfigService({ AUTO_UPDATE_MAX_CHATS: '1000' }),
      ).stats().maxActiveChats,
    ).toBe(1000);
  });

  it('retains at most 1000 tracked chat records without creating Telegram operations', async () => {
    const service = new BotPostsService();
    for (let chatId = 1; chatId <= 1001; chatId++)
      await service.markBotPost(chatId, 10);
    expect(service.current(1)).toEqual({});
    expect(service.current(1001).latestBotMessageId).toBe(10);
    expect(service.stats()).toMatchObject({
      trackedChats: 1000,
      activeChats: 0,
      queuedTelegramOperations: 0,
    });
  });

  it('hydrates a recovered chart instrument and preserves pause through timeframe updates', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService();
    const ctx = context();
    await service.adoptChart(-10, 101, 3);
    const instrument = {
      provider: 'bybit',
      market: 'spot',
      ticker: 'BTCUSDT',
      uid: 'BTCUSDT',
      name: 'BTC',
      currency: 'USDT',
      minPriceIncrement: 0.01,
    };
    const timeframeRow = [
      { text: '1ч', callback_data: 'chart:bybit:spot:BTCUSDT:1h' },
    ];
    expect(
      await service.updateChart(
        ctx,
        Buffer.from('recovered'),
        {
          __chartMeta: { instrument, timeframe: '1h' },
          reply_markup: {
            inline_keyboard: [
              timeframeRow,
              [{ callback_data: 'chart:pause', text: 'pause' }],
            ],
          },
        },
        service.current(-10, 3).chart,
        () => true,
      ),
    ).toBe(true);
    expect(service.current(-10, 3).chart).toMatchObject({
      instrument,
      timeframe: '1h',
      paused: true,
    });
    const keyboard =
      ctx.telegram.editMessageMedia.mock.calls[0][4].reply_markup
        .inline_keyboard;
    expect(keyboard[0]).toEqual(timeframeRow);
    expect(keyboard[1][0].callback_data).toBe('chart:resume');
    expect(service.stats().activeChats).toBe(0);
  });

  it('serializes a pause and timeframe generation with a pause button based on the latest state', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService();
    const ctx = context();
    await service.photo(ctx, Buffer.from('chart'));
    const paused = service.pauseChart(ctx, true);
    const frame = service.updateChart(
      ctx,
      Buffer.from('frame'),
      {
        reply_markup: {
          inline_keyboard: [
            [{ callback_data: 'chart:bybit:spot:BTCUSDT:1h', text: '1h' }],
            [{ callback_data: 'chart:pause' }],
          ],
        },
      },
      service.current(-10, 3).chart,
      () => true,
    );
    await jest.advanceTimersByTimeAsync(280);
    await paused;
    expect(await frame).toBe(true);
    expect(service.current(-10, 3).chart.paused).toBe(true);
    expect(
      ctx.telegram.editMessageReplyMarkup.mock.calls[0][3].inline_keyboard[0][0]
        .callback_data,
    ).toBe('chart:resume');
    expect(
      ctx.telegram.editMessageMedia.mock.calls[0][4].reply_markup
        .inline_keyboard[1][0].callback_data,
    ).toBe('chart:resume');
  });

  it('handles channel post command ids, thread slots and adjacency consistently', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService();
    const base = context();
    const ctx = {
      chat: { id: -10, type: 'channel' },
      channelPost: { message_id: 102, message_thread_id: 9 },
      telegram: base.telegram,
    };
    await service.photo(ctx, Buffer.from('first'));
    const edit = service.photo(ctx, Buffer.from('second'));
    await jest.advanceTimersByTimeAsync(140);
    await edit;
    expect(base.telegram.editMessageMedia).toHaveBeenCalledTimes(1);
    const removed = service.removeCommand(ctx);
    await jest.advanceTimersByTimeAsync(140);
    expect(await removed).toBe(true);
    expect(base.telegram.deleteMessage).toHaveBeenCalledWith(-10, 102);
    expect(service.current(-10, 9)).toMatchObject({
      chart: { messageId: 101 },
      latestDeletedCommandId: 102,
    });
  });

  it('verifies missing group delete permission once and retries only previously failed explicit commands after success', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService();
    const base = context();
    const getChatMember = jest.fn().mockResolvedValue({ status: 'member' });
    const ctx = {
      ...base,
      chat: { id: -10, type: 'supergroup' },
      botInfo: { id: 5 },
      telegram: { ...base.telegram, getChatMember },
    };
    ctx.telegram.deleteMessage.mockRejectedValueOnce({
      response: {
        error_code: 400,
        description: "Bad Request: message can't be deleted",
      },
    });
    const failed = service.removeCommand(ctx);
    await jest.advanceTimersByTimeAsync(140);
    expect(await failed).toBe(false);
    expect(getChatMember).toHaveBeenCalledWith(-10, 5);
    expect(service.stats().missingDeletePermissionChats).toBe(1);
    ctx.message.message_id = 103;
    const success = service.removeCommand(ctx);
    await jest.advanceTimersByTimeAsync(280);
    expect(await success).toBe(true);
    expect(
      ctx.telegram.deleteMessage.mock.calls.map((call) => call[1]),
    ).toEqual([102, 103, 102]);
    expect(getChatMember).toHaveBeenCalledTimes(1);
    expect(service.stats().missingDeletePermissionChats).toBe(0);
  });

  function registry() {
    let value: any;
    jest.spyOn(fs, 'statfsSync').mockReturnValue({ type: 0x01021994 } as any);
    jest
      .spyOn(RamPostState.prototype, 'read')
      .mockImplementation(() => value && JSON.parse(JSON.stringify(value)));
    jest
      .spyOn(RamPostState.prototype, 'write')
      .mockImplementation((snapshot) => {
        value = JSON.parse(JSON.stringify(snapshot));
      });
    return new ConfigService({
      POSTS_STATE_FILE: '/run/twilingcrypts-bot/posts.json',
    });
  }

  const btc = {
    provider: 'bybit',
    market: 'spot',
    ticker: 'BTCUSDT',
    uid: 'spot:BTCUSDT',
    name: 'Bitcoin',
    currency: 'USDT',
    minPriceIncrement: 0.01,
  };

  it('restores active post IDs from RAM after restart and edits the existing chart', async () => {
    const config = registry();
    const first = new BotPostsService(config);
    const ctx = context();
    await first.photo(ctx, Buffer.from('BTC'), {
      __chartMeta: { instrument: btc, timeframe: '5m' },
    });
    const expected = first.current(-10, 3).chart;
    const restarted = new BotPostsService(config);
    expect(restarted.current(-10, 3).chart).toEqual(expected);
    expect(restarted.stats()).toMatchObject({
      activeCharts: 1,
      restartSafePostRegistry: true,
    });
    await restarted.photo(ctx, Buffer.from('BTC new'), {
      __chartMeta: { instrument: btc, timeframe: '1h' },
    });
    expect(ctx.telegram.sendPhoto).toHaveBeenCalledTimes(1);
    expect(ctx.telegram.editMessageMedia).toHaveBeenCalledTimes(1);
    expect(restarted.current(-10, 3).chart.messageId).toBe(expected.messageId);
  });

  it('remembers a failed old-post deletion across restart and retries it in the background', async () => {
    jest.useFakeTimers();
    const config = registry();
    const first = new BotPostsService(config);
    const ctx = context();
    await first.photo(ctx, Buffer.from('BTC'));
    ctx.message.message_id = 110;
    ctx.telegram.sendPhoto.mockResolvedValueOnce({ message_id: 111 });
    ctx.telegram.deleteMessage.mockRejectedValueOnce(
      new Error('temporary network failure'),
    );
    const replacement = first.photo(ctx, Buffer.from('BTC latest'));
    await jest.advanceTimersByTimeAsync(280);
    await replacement;
    expect(first.stats().pendingPostDeletes).toBe(1);
    const restarted = new BotPostsService(config);
    restarted.bindTelegram(ctx.telegram);
    expect(restarted.stats().pendingPostDeletes).toBe(1);
    await jest.advanceTimersByTimeAsync(60_000);
    await restarted.cleanupStalePosts();
    expect(
      ctx.telegram.deleteMessage.mock.calls.map((call) => call[1]),
    ).toEqual([101, 101]);
    expect(restarted.stats().pendingPostDeletes).toBe(0);
    expect(restarted.current(-10, 3).chart.messageId).toBe(111);
  });

  it('caps obsolete post deletion at three calls across restarts without claiming success', async () => {
    jest.useFakeTimers();
    const config = registry();
    const first = new BotPostsService(config);
    const ctx = context();
    ctx.telegram.deleteMessage.mockRejectedValue({
      response: { error_code: 429, parameters: { retry_after: 1 } },
    });
    const callback = {
      ...ctx,
      callbackQuery: { message: { chat: ctx.chat, message_id: 99 } },
    };
    expect(await first.discardOldChart(callback)).toBe(false);
    await jest.advanceTimersByTimeAsync(60_000);
    await first.cleanupStalePosts();
    const second = new BotPostsService(config);
    second.bindTelegram(ctx.telegram);
    await jest.advanceTimersByTimeAsync(299_999);
    await second.cleanupStalePosts();
    expect(ctx.telegram.deleteMessage).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(await second.discardOldChart(callback)).toBe(false);
    await jest.advanceTimersByTimeAsync(3600_000);
    await second.cleanupStalePosts();
    expect(ctx.telegram.deleteMessage).toHaveBeenCalledTimes(3);
    expect(second.stats().pendingPostDeletes).toBe(0);
  });

  it('bounds old command retries even when newer commands keep succeeding', async () => {
    jest.useFakeTimers();
    const config = registry();
    const ctx = context();
    ctx.telegram.deleteMessage.mockImplementation(async (_, id) => {
      if (id === 102) throw new Error('denied');
      return true;
    });
    for (let id = 102; id < 108; id++) {
      ctx.message.message_id = id;
      const task = new BotPostsService(config).removeCommand(ctx);
      await jest.advanceTimersByTimeAsync(500);
      await task;
    }
    expect(
      ctx.telegram.deleteMessage.mock.calls.filter((call) => call[1] === 102),
    ).toHaveLength(3);
  });

  it('retries a due deletion after a chart edit without blocking other chats', async () => {
    jest.useFakeTimers();
    const service = new BotPostsService();
    const ctx = context();
    await service.photo(ctx, Buffer.from('old'));
    ctx.message.message_id = 110;
    ctx.telegram.deleteMessage.mockRejectedValueOnce({
      response: { error_code: 400, description: "message can't be deleted" },
    });
    const replacement = service.photo(ctx, Buffer.from('current'));
    await jest.advanceTimersByTimeAsync(280);
    await replacement;
    expect(service.stats().pendingPostDeletes).toBe(1);

    await jest.advanceTimersByTimeAsync(60_000);
    const chart = service.current(-10, 3).chart;
    const edit = service.updateChart(
      ctx,
      Buffer.from('new frame'),
      {},
      chart,
      () => true,
    );
    await jest.advanceTimersByTimeAsync(0);
    const other = service.text({ ...ctx, chat: { id: -20 } }, 'index');
    await jest.advanceTimersByTimeAsync(280);
    expect(service.stats()).toMatchObject({
      queuedTelegramOperations: 0,
      pendingPostDeletes: 0,
    });
    expect(await edit).toBe(true);
    await other;
    expect(ctx.telegram.deleteMessage.mock.calls).toEqual([
      [-10, 101],
      [-10, 101],
    ]);
    expect(service.current(-10, 3).chart.messageId).toBe(chart.messageId);
    expect(service.current(-20, 3).index).toBeDefined();
  });

  it('keeps only one chart of an instrument across topics in the same chat and preserves the index', async () => {
    const service = new BotPostsService();
    const ctx = context();
    await service.text(ctx, 'index');
    await service.photo(ctx, Buffer.from('BTC 5m'), {
      __chartMeta: { instrument: btc, timeframe: '5m' },
    });
    const old = service.current(-10, 3).chart;
    const next = { ...ctx, message: { message_id: 110, message_thread_id: 4 } };
    await service.photo(next, Buffer.from('BTC 1h'), {
      __chartMeta: { instrument: btc, timeframe: '1h' },
    });
    expect(service.listCharts()).toHaveLength(1);
    expect(service.current(-10, 3).chart).toBeUndefined();
    expect(service.current(-10, 3).index.messageId).toBe(101);
    expect(ctx.telegram.deleteMessage).toHaveBeenCalledWith(-10, old.messageId);
    expect(ctx.telegram.deleteMessage).not.toHaveBeenCalledWith(-10, 101);
    expect(
      await service.updateChart(
        ctx,
        Buffer.from('stale BTC'),
        {},
        old,
        () => true,
      ),
    ).toBe(false);
  });

  it('keeps different instruments in separate topics and the same instrument in different chats independent', async () => {
    const service = new BotPostsService();
    const ctx = context();
    await service.photo(ctx, Buffer.from('BTC'), {
      __chartMeta: { instrument: btc, timeframe: '5m' },
    });
    await service.photo(
      { ...ctx, message: { message_id: 110, message_thread_id: 4 } },
      Buffer.from('ETH'),
      {
        __chartMeta: {
          instrument: { ...btc, uid: 'ETH', ticker: 'ETHUSDT' },
          timeframe: '1h',
        },
      },
    );
    await service.photo(
      { ...ctx, chat: { id: -20 } },
      Buffer.from('BTC other chat'),
      { __chartMeta: { instrument: btc, timeframe: '1h' } },
    );
    expect(service.listCharts()).toHaveLength(3);
    expect(ctx.telegram.deleteMessage).not.toHaveBeenCalled();
  });

  it('removes a clicked obsolete chart without touching any current post', async () => {
    const service = new BotPostsService();
    const ctx = context();
    await service.photo(ctx, Buffer.from('latest'));
    const callback = {
      ...ctx,
      callbackQuery: { message: { message_id: 99, chat: ctx.chat } },
    };
    expect(await service.discardOldChart(callback)).toBe(true);
    expect(ctx.telegram.deleteMessage).toHaveBeenCalledWith(-10, 99);
    callback.callbackQuery.message.message_id = 101;
    expect(await service.discardOldChart(callback)).toBe(false);
    expect(ctx.telegram.deleteMessage).toHaveBeenCalledTimes(1);
  });

  it('does not drop the earlier chart when publishing its replacement fails', async () => {
    const service = new BotPostsService();
    const ctx = context();
    await service.photo(ctx, Buffer.from('BTC'), {
      __chartMeta: { instrument: btc, timeframe: '5m' },
    });
    ctx.telegram.sendPhoto.mockRejectedValueOnce(new Error('offline'));
    await expect(
      service.photo(
        { ...ctx, message: { message_id: 110, message_thread_id: 4 } },
        Buffer.from('new'),
        { __chartMeta: { instrument: btc, timeframe: '1h' } },
      ),
    ).rejects.toThrow('send failed');
    expect(service.listCharts()).toHaveLength(1);
    expect(service.current(-10, 3).chart.messageId).toBe(101);
    expect(ctx.telegram.deleteMessage).not.toHaveBeenCalled();
  });

  it('rejects invalid saved message identities instead of silently starting with an empty registry', () => {
    const config = registry();
    (RamPostState.prototype.read as jest.Mock).mockReturnValue({
      version: 1,
      chats: [
        { chatId: -10, chart: { messageId: -1, revision: 1, paused: false } },
      ],
      activeOrder: [],
    });
    expect(() => new BotPostsService(config)).toThrow(
      'Invalid bot post registry',
    );
  });
});
