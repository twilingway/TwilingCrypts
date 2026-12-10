import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { AdminStatsService } from './admin-stats.service';
import { UsageStatsService, UsagePeriod } from './usage-stats.service';

const ADMIN = 123456;
const NOW = Date.UTC(2026, 11, 10, 12);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const BOT = { id: 900, username: 'OurBot' };

function context(text = '/stats', id = ADMIN, type = 'private'): any {
  return {
    chat: { id, type, first_name: 'Admin' },
    from: { id, is_bot: false, first_name: 'Admin', username: 'TwilingWay' },
    botInfo: BOT,
    update: { update_id: 42 },
    message: { text, date: NOW / 1000 },
    reply: jest.fn().mockResolvedValue({ message_id: 10 }),
    answerCbQuery: jest.fn().mockResolvedValue(true),
    editMessageText: jest.fn().mockResolvedValue(true),
  };
}

function callback(data: string, id = ADMIN, type = 'private'): any {
  const ctx = context('', id, type);
  delete ctx.message;
  ctx.callbackQuery = {
    data,
    from: ctx.from,
    message: { message_id: 10, chat: ctx.chat, date: (NOW - DAY) / 1000 },
  };
  return ctx;
}

function setup(adminId: unknown = String(ADMIN)) {
  const usage = new UsageStatsService(
    new ConfigService({ USAGE_STATS_FILE: '' }),
  );
  const posts = {
    trackedChats: jest.fn().mockReturnValue([]),
    stats: jest.fn().mockReturnValue({
      activeChats: 0,
      activeCharts: 0,
      activeIndexes: 0,
      maxActiveChats: 100,
    }),
  };
  let middleware: any;
  const bot = {
    botInfo: BOT,
    use: jest.fn((handler) => {
      middleware = handler;
    }),
    telegram: {
      getChat: jest.fn().mockImplementation(async (id) => ({
        id,
        type: 'supergroup',
        title: `Hydrated ${id}`,
        pinned_message: { text: 'DO_NOT_KEEP' },
      })),
      setMyCommands: jest.fn().mockResolvedValue(true),
    },
  };
  const service = new AdminStatsService(
    new ConfigService({ TELEGRAM_ADMIN_USER_ID: adminId }),
    usage,
    posts as any,
    bot as any,
  );
  return {
    service,
    usage,
    posts,
    bot,
    middleware: (ctx: any, next = jest.fn().mockResolvedValue(undefined)) =>
      middleware(ctx, next),
  };
}

function tracked(
  chatId: number,
  activeCharts = 1,
  pausedCharts = 0,
  activeIndexes = 0,
  pausedIndexes = 0,
): any {
  return {
    chatId,
    activeCharts,
    pausedCharts,
    activeIndexes,
    pausedIndexes,
    instruments: ['BTCUSDT', 'SBER'],
  };
}

describe('AdminStatsService private reports and observation', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('pins the owner by numeric id in that same private chat, never by username', async () => {
    const { service, usage } = setup();
    expect(service.isAdmin(context())).toBe(true);
    for (const ctx of [
      context('/stats', 777),
      context('/stats', ADMIN, 'group'),
      context('/stats', ADMIN, 'supergroup'),
      { ...context(), from: { id: 777, username: 'TwilingWay' } },
      { ...context(), chat: { id: 777, type: 'private' } },
    ]) {
      expect(service.isAdmin(ctx)).toBe(false);
      await service.show(ctx);
      expect(ctx.reply).not.toHaveBeenCalled();
    }
    const owner = context();
    await service.show(owner);
    expect(owner.reply).toHaveBeenCalledWith(
      expect.stringContaining('Статистика'),
      expect.objectContaining({ protect_content: true, parse_mode: 'HTML' }),
    );
    expect(usage.summary('day').users).toBe(0);
  });

  it('disables the owner gate and menu for an absent, unsafe or invalid configured id', async () => {
    for (const id of [
      undefined,
      '',
      'TwilingWay',
      0,
      -1,
      '1e3',
      '9007199254740992',
    ]) {
      const { service, bot } = setup(id === undefined ? null : id);
      expect(service.isAdmin(context())).toBe(false);
      await service.registerMenu([{ command: 'start', description: 'Начать' }]);
      expect(bot.telegram.setMyCommands).not.toHaveBeenCalled();
    }
  });

  it('acknowledges unauthorized callbacks without text, edits, sampling or data', async () => {
    const { service, posts, bot } = setup();
    for (const ctx of [
      callback('stats:day:users:0', 777),
      callback('stats:day:users:0', ADMIN, 'group'),
    ]) {
      await service.onStatsAction(ctx);
      expect(ctx.answerCbQuery).toHaveBeenCalledWith();
      expect(ctx.editMessageText).not.toHaveBeenCalled();
      expect(ctx.reply).not.toHaveBeenCalled();
    }
    expect(posts.trackedChats).not.toHaveBeenCalled();
    expect(bot.telegram.getChat).not.toHaveBeenCalled();
  });

  it('adds only stats to the owner-specific menu without mutating global commands', async () => {
    const { service, bot } = setup();
    const base = [
      { command: 'start', description: 'Начать' },
      { command: 'help', description: 'Помощь' },
    ];
    await service.registerMenu(base);
    expect(base).toHaveLength(2);
    expect(bot.telegram.setMyCommands).toHaveBeenCalledTimes(1);
    expect(bot.telegram.setMyCommands).toHaveBeenCalledWith(
      [...base, { command: 'stats', description: 'Статистика бота' }],
      { scope: { type: 'chat', chat_id: ADMIN } },
    );
  });

  it('installs middleware immediately, observes actual commands and passes update ids for deduplication', async () => {
    const { bot, middleware, usage } = setup();
    const observe = jest.spyOn(usage, 'observe');
    expect(bot.use).toHaveBeenCalledTimes(1);
    for (const text of [
      '/start',
      '/help',
      '/index',
      '/moex',
      '/chart SBER',
      '/search ВТБ',
      '/btc',
      '/eth',
      '/sber',
      '/gazp',
      '/chart@OurBot BTC',
      '!BTC',
      '!BTCUSDT.P 15m',
      '!ВТБ',
      '!Газпром нефть 1ч',
      '! hello',
    ]) {
      const ctx = context(text, 77, 'group');
      ctx.message.date = (NOW - 5000) / 1000;
      const next = jest.fn().mockResolvedValue(undefined);
      await middleware(ctx, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(observe).toHaveBeenLastCalledWith({
        at: NOW - 5000,
        user: { id: 77, name: 'Admin', username: 'TwilingWay' },
        chat: { id: 77, type: 'group', title: '77' },
        updateId: 42,
      });
    }
    // The core, rather than a second middleware registry, owns idempotency.
    expect(usage.summary('day').users).toBe(1);
    expect(usage.summary('day').chats).toBe(1);
  });

  it('ignores statistics, foreign bot commands, unrelated callbacks and arbitrary group text', async () => {
    const { middleware, usage } = setup();
    const observe = jest.spyOn(usage, 'observe');
    for (const text of [
      '/stats',
      '/stats@OurBot',
      '/statusinfo',
      '/clearstatus',
      '/chart@otherbot BTC',
      '/unknown',
      'hello group',
      'BTC',
      '/indexgarbage',
    ])
      await middleware(context(text, -77, 'group'));
    for (const data of [
      'stats:day:summary:0',
      'stats:hour:users:1',
      'random:data',
    ])
      await middleware(callback(data));
    expect(observe).not.toHaveBeenCalled();
  });

  it('observes only replies to this bot ticker/name prompt, not quoted third-party prompts', async () => {
    const { middleware, usage } = setup();
    const observe = jest.spyOn(usage, 'observe');
    for (const prompt of [
      'Введите тикер или название, например BTC.',
      'Введите название или тикер, например ВТБ.',
    ]) {
      const ctx = context('Газпром', 77, 'group');
      ctx.message.reply_to_message = {
        from: { id: BOT.id, is_bot: true },
        text: prompt,
      };
      await middleware(ctx);
    }
    expect(observe).toHaveBeenCalledTimes(2);
    for (const reply of [
      { from: { id: 999 }, text: 'Введите тикер или название' },
      { from: { id: BOT.id }, text: 'Обычный пост' },
    ]) {
      const ctx = context('Газпром', 77, 'group');
      ctx.message.reply_to_message = reply;
      await middleware(ctx);
    }
    expect(observe).toHaveBeenCalledTimes(2);
  });

  it('timestamps chart/index/pick/quote clicks at click time and omits bot users', async () => {
    const { middleware, usage } = setup();
    const observe = jest.spyOn(usage, 'observe');
    for (const data of [
      'chart:pause',
      'index:resume',
      'pick:tbank:share:SBER:1h',
      'quote:tbank:share:SBER:1h',
    ])
      await middleware(callback(data));
    expect(observe).toHaveBeenLastCalledWith(
      expect.objectContaining({ at: NOW, updateId: 42 }),
    );
    const channel = context('!BTC', -100, 'channel');
    channel.from = { id: 1087968824, is_bot: true, first_name: 'Anonymous' };
    channel.channelPost = {
      ...channel.message,
      chat: { id: -100, type: 'channel', title: 'Channel' },
    };
    channel.chat = channel.channelPost.chat;
    delete channel.message;
    await middleware(channel);
    expect(observe.mock.calls[observe.mock.calls.length - 1][0]).toEqual({
      at: NOW,
      chat: { id: -100, type: 'channel', title: 'Channel' },
      updateId: 42,
    });
  });

  it('uses now for malformed or future message dates and contains storage errors', async () => {
    const { middleware, usage } = setup();
    const observe = jest.spyOn(usage, 'observe');
    const future = context('/index');
    future.message.date = (NOW + DAY) / 1000;
    await middleware(future);
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ at: NOW }));
    observe.mockImplementation(() => {
      throw new Error('https://api.telegram.org/botSECRET');
    });
    const next = jest.fn().mockResolvedValue(undefined);
    await expect(
      middleware(context('/chart BTC'), next),
    ).resolves.toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
    expect(Logger.prototype.warn).toHaveBeenLastCalledWith(
      'Usage observation failed',
    );
  });

  it('paginates 10 users per callback message and preserves the selected period/view', async () => {
    const { service, usage } = setup();
    for (let id = 1; id <= 23; id++)
      usage.observe({
        at: NOW - 1000 + id,
        user: { id, name: `Person${id}` },
        chat: { id, type: 'private', title: `Chat${id}` },
      });
    const ctx = callback('stats:week:users:1');
    await service.onStatsAction(ctx);
    const [text, options] = ctx.editMessageText.mock.calls[0];
    expect(text).toContain('Люди · 7д');
    expect(text).toContain('Страница 2/3');
    expect(text).toContain('11. <b>Person13</b>');
    expect(text).toContain('20. <b>Person4</b>');
    expect(text).not.toContain('Person14</b>');
    expect(text).not.toContain('Person3</b>');
    const buttons = options.reply_markup.inline_keyboard.flat();
    expect(buttons).toContainEqual({
      text: '←',
      callback_data: 'stats:week:users:0',
    });
    expect(buttons).toContainEqual({
      text: '→',
      callback_data: 'stats:week:users:2',
    });
    expect(buttons).toContainEqual({
      text: 'Обновить',
      callback_data: 'stats:week:users:1',
    });
    expect(buttons).toContainEqual({
      text: '1ч',
      callback_data: 'stats:hour:users:0',
    });
    expect(ctx.reply).not.toHaveBeenCalled();
    const last = callback('stats:week:users:999');
    await service.onStatsAction(last);
    expect(last.editMessageText.mock.calls[0][0]).toContain('Страница 3/3');
  });

  it('forwards exact sliding period/time parameters to list and summary queries', async () => {
    const { service, usage } = setup();
    const users = jest.spyOn(usage, 'listUsers');
    const chats = jest.spyOn(usage, 'listChats');
    const summary = jest.spyOn(usage, 'summary');
    for (const period of ['hour', 'day', 'week', 'month'] as UsagePeriod[]) {
      await service.onStatsAction(callback(`stats:${period}:users:0`));
      expect(users).toHaveBeenLastCalledWith(period, NOW);
      await service.onStatsAction(callback(`stats:${period}:chats:0`));
      expect(chats).toHaveBeenLastCalledWith(period, NOW);
      await service.onStatsAction(callback(`stats:${period}:subscriptions:0`));
      expect(chats).toHaveBeenLastCalledWith(period, NOW);
    }
    await service.show(context());
    expect(summary.mock.calls.slice(-4)).toEqual([
      ['hour', NOW],
      ['day', NOW],
      ['week', NOW],
      ['month', NOW],
    ]);
  });

  it('serializes edits of the same private message so the latest period wins', async () => {
    const { service } = setup();
    let releaseFirst: () => void;
    const firstEdit = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = callback('stats:hour:users:0');
    first.editMessageText.mockReturnValueOnce(firstEdit);
    const firstRun = service.onStatsAction(first);
    for (let step = 0; step < 12; step++) await Promise.resolve();
    expect(first.editMessageText).toHaveBeenCalledTimes(1);
    const last = callback('stats:month:chats:0');
    const lastRun = service.onStatsAction(last);
    for (let step = 0; step < 12; step++) await Promise.resolve();
    expect(last.editMessageText).not.toHaveBeenCalled();
    releaseFirst();
    await Promise.all([firstRun, lastRun]);
    expect(last.editMessageText.mock.calls[0][0]).toContain('Чаты · 30д');
    expect(first.reply).not.toHaveBeenCalled();
    expect(last.reply).not.toHaveBeenCalled();
  });

  it('escapes HTML-injection metadata, caps row sizes, and shows local collection/update time', async () => {
    const { service, usage } = setup();
    const malicious = '<b onclick="x">&\'Hi</b>';
    const rows = Array.from({ length: 10 }, (_, index) => ({
      id: index + 1,
      name: malicious.repeat(100),
      username: '<script>',
      lastSeen: NOW,
      lastChatId: 55,
    }));
    jest.spyOn(usage, 'listUsers').mockReturnValue(rows);
    jest
      .spyOn(usage, 'getChat')
      .mockReturnValue({ id: 55, type: 'group', title: malicious.repeat(100) });
    const ctx = callback('stats:day:users:0');
    await service.onStatsAction(ctx);
    const text = ctx.editMessageText.mock.calls[0][0];
    expect(text).not.toContain('<script>');
    expect(text).not.toContain('<b onclick');
    expect(text).toContain('&lt;b onclick=&quot;x&quot;&gt;&amp;&#39;Hi');
    expect(text).toContain('16:00:00');
    expect(text).toContain('Астрахань, UTC+4');
    const visible = text
      .replace(/<[^>]*>/g, '')
      .replace(/&(?:lt|gt|amp|quot|#39);/g, 'x');
    expect(Array.from(visible).length).toBeLessThan(4096);
  });

  it('uses current widgets and independently samples active known subscriptions, not paused ones', async () => {
    const { service, usage, posts } = setup();
    for (const id of [-1, -2])
      usage.rememberChat({ id, type: 'group', title: `Group${id}` });
    posts.trackedChats.mockReturnValue([
      tracked(-1, 2, 1, 1, 1),
      tracked(-2, 0, 1, 0, 2),
    ]);
    const owner = context();
    await service.show(owner);
    const text = owner.reply.mock.calls[0][0];
    expect(text).toContain(
      'Сейчас графики: 2, пауза: 2; индексы: 1, пауза: 3.',
    );
    expect(text).toContain(
      'Люди — запросы и кнопки; чаты — обращения и активные отслеживания.',
    );
    expect(text).toContain('Зрителей сообщений Telegram посчитать нельзя.');
    expect(usage.summary('hour')).toMatchObject({
      users: 0,
      chats: 1,
      groups: 1,
    });
    const subscriptions = callback('stats:hour:subscriptions:0');
    await service.onStatsAction(subscriptions);
    expect(subscriptions.editMessageText.mock.calls[0][0]).toContain(
      'BTCUSDT, SBER',
    );
    expect(subscriptions.editMessageText.mock.calls[0][0]).not.toContain(
      'Group-2</b>',
    );
    posts.trackedChats.mockReturnValue([]);
    const inactive = callback('stats:hour:subscriptions:0');
    await service.onStatsAction(inactive);
    expect(inactive.editMessageText.mock.calls[0][0]).toContain('Неактивно.');
    jest.setSystemTime(NOW + HOUR + 1);
    const expired = callback('stats:hour:subscriptions:0');
    await service.onStatsAction(expired);
    expect(expired.editMessageText.mock.calls[0][0]).toContain('Всего: 0.');
  });

  it('hydrates only known tracked ids, whitelists API metadata and bounds calls across refreshes', async () => {
    const { service, usage, posts, bot } = setup();
    posts.trackedChats.mockReturnValue(
      Array.from({ length: 15 }, (_, index) => tracked(-index - 1)),
    );
    const remember = jest.spyOn(usage, 'rememberChat');
    await service.show(context());
    expect(bot.telegram.getChat).toHaveBeenCalledTimes(10);
    expect(bot.telegram.getChat.mock.calls.map(([id]) => id)).toEqual(
      Array.from({ length: 10 }, (_, index) => -index - 1),
    );
    expect(remember).toHaveBeenCalledWith({
      id: -1,
      type: 'supergroup',
      title: 'Hydrated -1',
    });
    expect(JSON.stringify(remember.mock.calls)).not.toContain('DO_NOT_KEEP');
    expect(usage.summary('hour')).toMatchObject({ users: 0, chats: 10 });
    await service.show(context());
    expect(bot.telegram.getChat).toHaveBeenCalledTimes(10);
    jest.setSystemTime(NOW + 60_000);
    await service.show(context());
    expect(bot.telegram.getChat).toHaveBeenCalledTimes(15);
    await service.show(context());
    expect(bot.telegram.getChat).toHaveBeenCalledTimes(15);
  });

  it('does not hydrate names learned from observations until the daily metadata cache expires', async () => {
    const { service, middleware, posts, bot } = setup();
    const ctx = context('/index', -10, 'group');
    ctx.chat.title = 'Observed group';
    await middleware(ctx);
    posts.trackedChats.mockReturnValue([tracked(-10)]);
    await service.show(context());
    expect(bot.telegram.getChat).not.toHaveBeenCalled();
    jest.setSystemTime(NOW + DAY);
    await service.show(context());
    expect(bot.telegram.getChat).toHaveBeenCalledWith(-10);
  });

  it('does not let an expired replay prevent hydration of an unknown tracked chat', async () => {
    const { service, middleware, posts, bot, usage } = setup();
    const ctx = context('/index', -10, 'group');
    ctx.chat.title = 'Expired observation';
    ctx.message.date = (NOW - 31 * DAY) / 1000;
    await middleware(ctx);
    expect(usage.getChat(-10)).toBeUndefined();
    posts.trackedChats.mockReturnValue([tracked(-10)]);
    await service.show(context());
    expect(bot.telegram.getChat).toHaveBeenCalledWith(-10);
    expect(usage.getChat(-10)?.title).toBe('Hydrated -10');
  });

  it('runs bounded background sampling each minute and stops the timer on destroy', async () => {
    const { service, usage, posts, bot } = setup();
    posts.trackedChats.mockReturnValue(
      Array.from({ length: 12 }, (_, index) => tracked(-index - 1)),
    );
    const prune = jest.spyOn(usage, 'prune');
    service.onModuleInit();
    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(bot.telegram.getChat).toHaveBeenCalledTimes(5);
    expect(prune).toHaveBeenCalledWith(NOW + 60_000);
    expect(usage.summary('hour').users).toBe(0);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(bot.telegram.getChat).toHaveBeenCalledTimes(10);
    service.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(bot.telegram.getChat).toHaveBeenCalledTimes(10);
  });

  it('contains hydration, pruning, subscription and menu errors without exposing exception text', async () => {
    const { service, usage, posts, bot } = setup();
    posts.trackedChats.mockReturnValue([tracked(-1)]);
    bot.telegram.getChat.mockRejectedValue(new Error('SECRET'));
    jest.spyOn(usage, 'prune').mockImplementation(() => {
      throw new Error('SECRET');
    });
    jest.spyOn(usage, 'touchSubscriptions').mockImplementation(() => {
      throw new Error('SECRET');
    });
    bot.telegram.setMyCommands.mockRejectedValue(new Error('SECRET'));
    const ctx = context();
    await expect(service.show(ctx)).resolves.toBeUndefined();
    expect(ctx.reply).toHaveBeenCalledTimes(1);
    await expect(service.registerMenu([])).resolves.toBeUndefined();
    expect(
      JSON.stringify((Logger.prototype.warn as jest.Mock).mock.calls),
    ).not.toContain('SECRET');
  });
});
