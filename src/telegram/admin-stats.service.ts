import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Action, Ctx, InjectBot, Update } from 'nestjs-telegraf';
import { Telegraf } from 'telegraf';
import { BotPostsService } from './bot-posts.service';
import {
  UsageChat,
  UsageChatMetadata,
  UsagePeriod,
  UsageStatsService,
  USAGE_PERIODS,
  UsageUser,
} from './usage-stats.service';

type StatsView = 'summary' | 'users' | 'chats' | 'subscriptions';
interface TrackedChat {
  chatId: number;
  activeCharts: number;
  pausedCharts: number;
  activeIndexes: number;
  pausedIndexes: number;
  instruments: string[];
}
interface Sample {
  now: number;
  tracked: Map<number, TrackedChat>;
  maxActiveChats?: number;
}
interface MetadataCache {
  expiresAt: number;
  retryAt: number;
}
interface Button {
  text: string;
  callback_data: string;
}

const STATS_CALLBACK =
  /^stats:(hour|day|week|month):(summary|users|chats|subscriptions):(\d+)$/;
const COMMANDS = new Set([
  'start',
  'help',
  'index',
  'moex',
  'chart',
  'search',
  'btc',
  'eth',
  'sber',
  'gazp',
]);
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const PAGE_SIZE = 10;
const TYPES = ['private', 'group', 'supergroup', 'channel'];

@Injectable()
@Update()
export class AdminStatsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AdminStatsService.name);
  private readonly adminId?: number;
  private interval?: ReturnType<typeof setInterval>;
  private stopped = false;
  private backgroundRunning = false;
  private readonly metadataCache = new Map<number, MetadataCache>();
  private readonly hydrating = new Set<number>();
  private hydrationTimes: number[] = [];
  private backgroundHydrationTimes: number[] = [];
  private readonly latestEdits = new Map<string, number>();
  private readonly editQueues = new Map<string, Promise<void>>();
  private editSequence = 0;
  private readonly fullDate = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Astrakhan',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  private readonly shortDate = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Astrakhan',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  constructor(
    config: ConfigService,
    private readonly usage: UsageStatsService,
    private readonly posts: BotPostsService,
    @InjectBot() private readonly bot: Telegraf,
  ) {
    const raw = config.get<unknown>('TELEGRAM_ADMIN_USER_ID');
    const id =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
    if (Number.isSafeInteger(id) && id > 0) this.adminId = id;

    // Installed before Nest explores command/action handlers. Statistics errors
    // are contained here and never prevent the next market middleware running.
    this.bot.use(async (ctx: any, next) => {
      try {
        this.observeContext(ctx);
      } catch {
        this.logger.warn('Usage observation failed');
      }
      return next();
    });
  }

  isAdmin(ctx: any): boolean {
    const chat = ctx?.chat ?? ctx?.callbackQuery?.message?.chat;
    const from = ctx?.from ?? ctx?.callbackQuery?.from;
    return (
      this.adminId !== undefined &&
      chat?.type === 'private' &&
      chat.id === this.adminId &&
      from?.id === this.adminId
    );
  }

  async show(ctx: any, period: UsagePeriod = 'day'): Promise<void> {
    if (!this.isAdmin(ctx)) return;
    try {
      const sample = await this.sample(true);
      const report = this.render(
        this.validPeriod(period) ? period : 'day',
        'summary',
        0,
        sample,
      );
      await ctx.reply(report.text, {
        parse_mode: 'HTML',
        protect_content: true,
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: report.keyboard },
      });
    } catch {
      this.logger.warn('Admin statistics display failed');
    }
  }

  async registerMenu(
    baseCommands: Array<{ command: string; description: string }>,
  ): Promise<void> {
    if (this.adminId === undefined) return;
    const commands = baseCommands
      .filter(
        (item) =>
          !['stats', 'statusinfo', 'clearstatus'].includes(
            item.command.toLowerCase(),
          ),
      )
      .slice(0, 99)
      .map((item) => ({
        command: item.command,
        description: item.description,
      }));
    try {
      await this.bot.telegram.setMyCommands(
        [...commands, { command: 'stats', description: 'Статистика бота' }],
        { scope: { type: 'chat', chat_id: this.adminId } },
      );
    } catch {
      this.logger.warn('Admin statistics menu registration failed');
    }
  }

  onModuleInit(): void {
    if (this.interval) return;
    this.stopped = false;
    this.interval = setInterval(() => {
      if (this.stopped || this.backgroundRunning) return;
      this.backgroundRunning = true;
      void this.sample(false)
        .catch(() => this.logger.warn('Usage statistics sampling failed'))
        .finally(() => {
          this.backgroundRunning = false;
        });
    }, MINUTE);
    this.interval.unref?.();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.interval) clearInterval(this.interval);
    this.interval = undefined;
  }

  @Action(STATS_CALLBACK)
  async onStatsAction(@Ctx() ctx: any): Promise<void> {
    // Unauthorized callers get only an empty acknowledgement, never report data.
    try {
      await ctx.answerCbQuery();
    } catch {
      /* Expired callback. */
    }
    if (!this.isAdmin(ctx)) return;
    const message = ctx.callbackQuery?.message;
    if (message?.chat?.type !== 'private' || message.chat.id !== this.adminId)
      return;
    const match = STATS_CALLBACK.exec(String(ctx.callbackQuery?.data ?? ''));
    if (!match) return;
    const period = match[1] as UsagePeriod;
    const view = match[2] as StatsView;
    const requestedPage = Number(match[3]);
    const key = `${message.chat.id}:${message.message_id}`;
    const token = ++this.editSequence;
    if (!this.latestEdits.has(key) && this.latestEdits.size >= 1000)
      this.latestEdits.delete(this.latestEdits.keys().next().value);
    this.latestEdits.set(key, token);
    let editing: Promise<void> | undefined;
    try {
      const sample = await this.sample(true);
      if (this.latestEdits.get(key) !== token) return;
      const report = this.render(period, view, requestedPage, sample);
      // Serialize edits of one message so a slow previous request cannot
      // overwrite the period selected by a later click.
      editing = (this.editQueues.get(key) ?? Promise.resolve())
        .catch(() => undefined)
        .then(async () => {
          if (this.latestEdits.get(key) !== token) return;
          await ctx.editMessageText(report.text, {
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: { inline_keyboard: report.keyboard },
          });
        });
      this.editQueues.set(key, editing);
      await editing;
    } catch (error) {
      if (
        !/message is not modified/i.test(
          String(error?.response?.description ?? ''),
        )
      )
        this.logger.warn('Admin statistics update failed');
    } finally {
      if (editing && this.editQueues.get(key) === editing)
        this.editQueues.delete(key);
      if (this.latestEdits.get(key) === token) this.latestEdits.delete(key);
    }
  }

  private observeContext(ctx: any): void {
    const callback = ctx.callbackQuery;
    const incoming = ctx.message ?? ctx.channelPost;
    if (callback) {
      if (!/^(?:chart|index|pick|quote):/.test(String(callback.data ?? '')))
        return;
    } else if (!this.isMarketMessage(ctx, incoming)) {
      return;
    }
    const chat = ctx.chat ?? callback?.message?.chat ?? incoming?.chat;
    if (!chat || !TYPES.includes(chat.type) || !this.validChatId(chat.id))
      return;
    const now = Date.now();
    // A callback is a new interaction; the attached post may be months old.
    const messageAt =
      !callback && Number.isSafeInteger(incoming?.date)
        ? incoming.date * 1000
        : NaN;
    const at =
      Number.isSafeInteger(messageAt) && messageAt > 0 && messageAt <= now
        ? messageAt
        : now;
    const from = ctx.from ?? callback?.from ?? incoming?.from;
    const user =
      from && !from.is_bot && Number.isSafeInteger(from.id) && from.id > 0
        ? {
            id: from.id,
            name:
              [from.first_name, from.last_name]
                .filter((part) => typeof part === 'string')
                .join(' ')
                .trim() ||
              from.username ||
              String(from.id),
            ...(typeof from.username === 'string'
              ? { username: from.username }
              : {}),
          }
        : undefined;
    const meta = this.chatMetadata(chat);
    if (!meta) return;
    this.usage.observe({
      at,
      ...(user ? { user } : {}),
      chat: meta,
      ...(Number.isSafeInteger(ctx.update?.update_id) &&
      ctx.update.update_id >= 0
        ? { updateId: ctx.update.update_id }
        : {}),
    });
    // A replay older than retention can be ignored by the core. It must not
    // suppress hydration for an otherwise unknown tracked chat for a whole day.
    const stored = this.usage.getChat(chat.id);
    if (
      stored?.title &&
      stored.title !== String(chat.id) &&
      at >= now - 30 * DAY
    )
      this.cacheMetadata(chat.id, { expiresAt: now + DAY, retryAt: 0 });
  }

  private isMarketMessage(ctx: any, incoming: any): boolean {
    if (typeof incoming?.text !== 'string') return false;
    const text = incoming.text.trim();
    const command = /^\/([a-z]+)(?:@([a-z0-9_]+))?(?:\s|$)/i.exec(text);
    if (command) {
      const ownUsername =
        ctx.botInfo?.username ?? (this.bot as any).botInfo?.username;
      if (
        command[2] &&
        (!ownUsername || command[2].toLowerCase() !== ownUsername.toLowerCase())
      )
        return false;
      return COMMANDS.has(command[1].toLowerCase());
    }
    // The chart router handles every bang-prefixed input, including names with
    // spaces, Russian timeframe suffixes and requests resulting in ticker help.
    if (text.startsWith('!')) return true;
    const prompt = incoming.reply_to_message;
    const ownId = ctx.botInfo?.id ?? (this.bot as any).botInfo?.id;
    return (
      Number.isSafeInteger(ownId) &&
      ownId > 0 &&
      prompt?.from?.id === ownId &&
      typeof prompt.text === 'string' &&
      /^(?:Введите тикер|Введите название)(?:\s|$)/.test(prompt.text) &&
      /^[\p{L}\p{N}][\p{L}\p{N} ._/@&()-]{0,63}$/u.test(text)
    );
  }

  private async sample(manual: boolean): Promise<Sample> {
    let tracked = this.readTracked();
    await this.hydrateMetadata(tracked, manual);
    tracked = this.readTracked();
    const now = Date.now();
    if (!this.stopped) {
      try {
        this.usage.prune(now);
      } catch {
        this.logger.warn('Usage statistics pruning failed');
      }
      try {
        const ids = [...tracked.values()]
          .filter(
            (row) =>
              row.activeCharts + row.activeIndexes > 0 &&
              this.usage.getChat(row.chatId),
          )
          .map((row) => row.chatId);
        this.usage.touchSubscriptions(ids, now);
      } catch {
        this.logger.warn('Usage subscription sampling failed');
      }
    }
    let maxActiveChats: number | undefined;
    try {
      const value = this.posts.stats().maxActiveChats;
      if (Number.isSafeInteger(value) && value >= 0) maxActiveChats = value;
    } catch {
      this.logger.warn('Usage widget sampling failed');
    }
    return { now, tracked, maxActiveChats };
  }

  private readTracked(): Map<number, TrackedChat> {
    const result = new Map<number, TrackedChat>();
    try {
      const provider = this.posts as BotPostsService & {
        trackedChats?: () => TrackedChat[];
      };
      const rows = provider.trackedChats?.() ?? [];
      for (const row of rows.slice(0, 1000)) {
        if (!this.validChatId(row.chatId)) continue;
        result.set(row.chatId, {
          chatId: row.chatId,
          activeCharts: this.count(row.activeCharts),
          pausedCharts: this.count(row.pausedCharts),
          activeIndexes: this.count(row.activeIndexes),
          pausedIndexes: this.count(row.pausedIndexes),
          instruments: Array.isArray(row.instruments)
            ? [
                ...new Set(
                  row.instruments
                    .filter((item) => typeof item === 'string')
                    .map((item) => this.clean(item, 32)),
                ),
              ].slice(0, 32)
            : [],
        });
      }
    } catch {
      this.logger.warn('Usage tracked chats sampling failed');
    }
    return result;
  }

  private async hydrateMetadata(
    tracked: Map<number, TrackedChat>,
    manual: boolean,
  ): Promise<void> {
    const now = Date.now();
    this.hydrationTimes = this.hydrationTimes.filter((at) => at > now - MINUTE);
    this.backgroundHydrationTimes = this.backgroundHydrationTimes.filter(
      (at) => at > now - MINUTE,
    );
    const work: Array<Promise<void>> = [];
    const maximum = manual ? 10 : 5;
    for (const id of tracked.keys()) {
      if (work.length >= maximum || this.hydrationTimes.length >= 10) break;
      if (!manual && this.backgroundHydrationTimes.length >= 5) break;
      if (this.hydrating.has(id)) continue;
      const cache = this.metadataCache.get(id);
      if (cache && (cache.expiresAt > now || cache.retryAt > now)) continue;
      let existing: UsageChatMetadata | undefined;
      try {
        existing = this.usage.getChat(id);
      } catch {
        /* Retry through bounded getChat. */
      }
      if (!cache && existing?.title && existing.title !== String(id)) {
        this.cacheMetadata(id, { expiresAt: now + DAY, retryAt: 0 });
        continue;
      }
      this.hydrationTimes.push(now);
      if (!manual) this.backgroundHydrationTimes.push(now);
      this.hydrating.add(id);
      this.cacheMetadata(id, { expiresAt: 0, retryAt: now + MINUTE });
      work.push(this.hydrateOne(id));
    }
    await Promise.all(work);
  }

  private async hydrateOne(id: number): Promise<void> {
    try {
      const chat = await this.bot.telegram.getChat(id);
      if (this.stopped) return;
      const meta = this.chatMetadata(chat);
      if (!meta || meta.id !== id) return;
      this.usage.rememberChat(meta);
      this.cacheMetadata(id, { expiresAt: Date.now() + DAY, retryAt: 0 });
    } catch {
      this.logger.warn('Usage chat metadata lookup failed');
    } finally {
      this.hydrating.delete(id);
    }
  }

  private cacheMetadata(id: number, entry: MetadataCache): void {
    this.metadataCache.delete(id);
    if (this.metadataCache.size >= 1000)
      this.metadataCache.delete(this.metadataCache.keys().next().value);
    this.metadataCache.set(id, entry);
  }

  private chatMetadata(chat: any): UsageChatMetadata | undefined {
    if (!chat || !this.validChatId(chat.id) || !TYPES.includes(chat.type))
      return undefined;
    const title =
      chat.type === 'private'
        ? [chat.first_name, chat.last_name]
            .filter((part) => typeof part === 'string')
            .join(' ')
            .trim() ||
          chat.title ||
          chat.username
        : chat.title;
    return {
      id: chat.id,
      type: chat.type,
      title: this.clean(title, 128) || String(chat.id),
      ...(typeof chat.username === 'string'
        ? { username: this.clean(chat.username, 32) }
        : {}),
    };
  }

  private render(
    period: UsagePeriod,
    view: StatsView,
    requestedPage: number,
    sample: Sample,
  ): { text: string; keyboard: Button[][] } {
    const label = USAGE_PERIODS.find((item) => item.key === period).label;
    const names: Record<StatsView, string> = {
      summary: 'Статистика',
      users: 'Люди',
      chats: 'Чаты',
      subscriptions: 'Подписки',
    };
    let rows: Array<UsageUser | UsageChat> = [];
    if (view === 'users') rows = this.usage.listUsers(period, sample.now);
    else if (view === 'chats') rows = this.usage.listChats(period, sample.now);
    else if (view === 'subscriptions') {
      const duration = USAGE_PERIODS.find(
        (item) => item.key === period,
      ).milliseconds;
      rows = this.usage
        .listChats(period, sample.now)
        .filter(
          (row) =>
            row.lastSubscriptionAt > 0 &&
            row.lastSubscriptionAt >= sample.now - duration &&
            row.lastSubscriptionAt <= sample.now,
        )
        .sort(
          (a, b) => b.lastSubscriptionAt - a.lastSubscriptionAt || a.id - b.id,
        );
    }
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    const page =
      view === 'summary' || !Number.isSafeInteger(requestedPage)
        ? 0
        : Math.max(0, Math.min(requestedPage, pages - 1));
    const lines = [`<b>${names[view]} · ${label}</b>`];
    if (view === 'summary') {
      for (const item of USAGE_PERIODS) {
        const summary = this.usage.summary(item.key, sample.now);
        lines.push(
          `Последние ${item.label}: люди ${summary.users}, чаты ${summary.chats} (ЛС ${summary.privateChats}, группы ${summary.groups}, каналы ${summary.channels})`,
        );
      }
      const total = [...sample.tracked.values()].reduce(
        (sum, row) => ({
          activeCharts: sum.activeCharts + row.activeCharts,
          pausedCharts: sum.pausedCharts + row.pausedCharts,
          activeIndexes: sum.activeIndexes + row.activeIndexes,
          pausedIndexes: sum.pausedIndexes + row.pausedIndexes,
          activeChats:
            sum.activeChats +
            (row.activeCharts + row.activeIndexes > 0 ? 1 : 0),
        }),
        {
          activeCharts: 0,
          pausedCharts: 0,
          activeIndexes: 0,
          pausedIndexes: 0,
          activeChats: 0,
        },
      );
      lines.push(
        '',
        `Сейчас графики: ${total.activeCharts}, пауза: ${total.pausedCharts}; индексы: ${total.activeIndexes}, пауза: ${total.pausedIndexes}.`,
        `Активных чатов: ${total.activeChats}${
          sample.maxActiveChats === undefined
            ? ''
            : `; лимит: ${sample.maxActiveChats}`
        }.`,
      );
    } else {
      lines.push(`Всего: ${rows.length}. Страница ${page + 1}/${pages}.`, '');
      if (!rows.length) lines.push('За этот период записей нет.');
      rows
        .slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
        .forEach((row, index) => {
          const number = page * PAGE_SIZE + index + 1;
          if (view === 'users')
            lines.push(this.userRow(row as UsageUser, number));
          else
            lines.push(
              this.chatRow(
                row as UsageChat,
                number,
                sample.tracked.get(row.id),
                view === 'subscriptions',
              ),
            );
        });
    }
    lines.push(
      '',
      `Сбор с ${this.date(this.usage.startedAt, true)}.`,
      `Обновлено: ${this.date(sample.now, true)} · Астрахань, UTC+4.`,
      'Люди — запросы и кнопки; чаты — обращения и активные отслеживания.',
      'Зрителей сообщений Telegram посчитать нельзя.',
    );
    return {
      text: lines.join('\n'),
      keyboard: this.keyboard(period, view, page, pages),
    };
  }

  private userRow(user: UsageUser, number: number): string {
    let chat = '—';
    if (this.validChatId(user.lastChatId)) {
      const meta = this.usage.getChat(user.lastChatId);
      chat = meta
        ? this.escape(this.clean(meta.title, 48))
        : String(user.lastChatId);
    }
    const handle = user.username
      ? ` @${this.escape(this.clean(user.username, 32))}`
      : '';
    return `${number}. <b>${this.escape(
      this.clean(user.name, 48),
    )}</b>${handle} [${user.id}]\n   Активность: ${this.date(
      user.lastSeen,
    )}; чат: ${chat}.`;
  }

  private chatRow(
    chat: UsageChat,
    number: number,
    current: TrackedChat | undefined,
    subscriptions: boolean,
  ): string {
    const types: Record<string, string> = {
      private: 'ЛС',
      group: 'группа',
      supergroup: 'супергруппа',
      channel: 'канал',
    };
    const handle = chat.username
      ? ` @${this.escape(this.clean(chat.username, 32))}`
      : '';
    const title = `${number}. <b>${this.escape(
      this.clean(chat.title, 64),
    )}</b>${handle} [${chat.id}] · ${types[chat.type] ?? 'чат'}`;
    const times = subscriptions
      ? `   Отслеживание: ${this.date(chat.lastSubscriptionAt)}.`
      : `   Обращение: ${this.date(chat.lastSeen)}; отслеживание: ${this.date(
          chat.lastSubscriptionAt,
        )}.`;
    const widgets =
      current &&
      current.activeCharts +
        current.pausedCharts +
        current.activeIndexes +
        current.pausedIndexes >
        0
        ? `Графики ${current.activeCharts}, пауза ${current.pausedCharts}; индексы ${current.activeIndexes}, пауза ${current.pausedIndexes}.`
        : 'Неактивно.';
    let instruments = '';
    if (subscriptions && current?.instruments.length) {
      const items = current.instruments
        .slice(0, 4)
        .map((item) => this.escape(this.clean(item, 18)));
      instruments = `\n   Инструменты: ${items.join(', ')}${
        current.instruments.length > 4
          ? `, ещё ${current.instruments.length - 4}`
          : ''
      }.`;
    }
    return `${title}\n${times}\n   ${widgets}${instruments}`;
  }

  private keyboard(
    period: UsagePeriod,
    view: StatsView,
    page: number,
    pages: number,
  ): Button[][] {
    const button = (
      text: string,
      key: UsagePeriod,
      target: StatsView,
      targetPage: number,
    ): Button => ({
      text,
      callback_data: `stats:${key}:${target}:${targetPage}`,
    });
    const rows: Button[][] = [
      USAGE_PERIODS.map((item) =>
        button(
          `${item.key === period ? '✓ ' : ''}${item.label}`,
          item.key,
          view,
          0,
        ),
      ),
      [
        button('Сводка', period, 'summary', 0),
        button('Люди', period, 'users', 0),
        button('Чаты', period, 'chats', 0),
        button('Подписки', period, 'subscriptions', 0),
      ],
    ];
    if (view !== 'summary' && pages > 1) {
      const navigation: Button[] = [];
      if (page > 0) navigation.push(button('←', period, view, page - 1));
      navigation.push(button(`${page + 1}/${pages}`, period, view, page));
      if (page + 1 < pages)
        navigation.push(button('→', period, view, page + 1));
      rows.push(navigation);
    }
    rows.push([button('Обновить', period, view, page)]);
    return rows;
  }

  private validPeriod(value: unknown): value is UsagePeriod {
    return USAGE_PERIODS.some((period) => period.key === value);
  }

  private validChatId(value: unknown): value is number {
    return Number.isSafeInteger(value) && value !== 0;
  }

  private count(value: unknown): number {
    return Number.isSafeInteger(value) && (value as number) >= 0
      ? Math.min(value as number, 100000)
      : 0;
  }

  private clean(value: unknown, limit: number): string {
    if (typeof value !== 'string') return '';
    return Array.from(
      value
        .slice(0, limit * 4)
        .normalize('NFKC')
        .replace(
          /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,
          ' ',
        )
        .replace(/\s+/gu, ' ')
        .trim(),
    )
      .slice(0, limit)
      .join('')
      .trim();
  }

  private escape(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  private date(value: number, full = false): string {
    if (!Number.isSafeInteger(value) || value <= 0) return '—';
    try {
      return (full ? this.fullDate : this.shortDate).format(value);
    } catch {
      return '—';
    }
  }
}
