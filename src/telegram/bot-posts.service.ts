import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Input } from 'telegraf';
import { indexKeyboard } from './index-keyboard';
import { RamPostState } from './ram-post-state';
import {
  CHART_TIMEFRAMES,
  ChartTimeframe,
  MarketInstrument,
} from '../charts/chart.types';

export type IndexKind = 'crypto' | 'moex';
export interface ChartPostMeta {
  instrument?: MarketInstrument;
  timeframe?: ChartTimeframe;
  imageCreatedAt?: number;
  barTime?: number;
  paused?: boolean;
}

interface PostState {
  index?: {
    messageId: number;
    paused: boolean;
    lastText?: string;
    kind: IndexKind;
  };
  chart?: { messageId: number; revision: number } & ChartPostMeta;
  latestBotMessageId?: number;
  latestDeletedCommandId?: number;
}

interface StoredChat extends PostState {
  chatId: number;
  threadId?: number;
}

interface StalePost {
  messageId: number;
  at: number;
  retryAt: number;
  failures?: number;
}

const DELETE_ATTEMPTS = 3;
const STALL_MS = 60_000;

@Injectable()
export class BotPostsService {
  private readonly logger = new Logger(BotPostsService.name);
  private readonly chats = new Map<string, StoredChat>();
  private readonly queues = new Map<number, Promise<unknown>>();
  private telegramQueue: Promise<unknown> = Promise.resolve();
  private nextTelegramAt = 0;
  private readonly activeOrder = new Map<number, true>();
  private readonly maxActiveChats: number;
  private queuedTelegramOperations = 0;
  private progressAt = 0;
  private rateLimitedUntil = 0;
  private telegram?: any;
  private readonly registry?: RamPostState;
  private readonly stalePosts = new Map<number, StalePost[]>();
  private readonly deletePermissionChecked = new Set<number>();
  private readonly missingDeletePermission = new Set<number>();
  private readonly failedCommands = new Map<
    number,
    Array<{ messageId: number; time: number; failures?: number }>
  >();

  constructor(@Optional() config?: ConfigService) {
    const raw = String(
      config?.get('AUTO_UPDATE_MAX_CHATS') ??
        process.env.AUTO_UPDATE_MAX_CHATS ??
        '',
    ).trim();
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
    this.maxActiveChats =
      Number.isSafeInteger(value) && value >= 1 && value <= 1000 ? value : 100;
    const stateFile = config?.get<string>('POSTS_STATE_FILE');
    if (stateFile) {
      this.registry = new RamPostState(stateFile);
      this.restore(this.registry.read());
    }
  }

  stats(): {
    trackedChats: number;
    activeChats: number;
    activeIndexes: number;
    activeCharts: number;
    maxTrackedChats: 1000;
    maxActiveChats: number;
    queuedTelegramOperations: number;
    telegramQueueIdleMs: number;
    telegramRetryAfterMs: number;
    telegramQueueStalled: boolean;
    missingDeletePermissionChats: number;
    restartSafePostRegistry: boolean;
    pendingPostDeletes: number;
  } {
    const rows = [...this.chats.values()];
    const now = performance.now();
    const idle = this.queuedTelegramOperations
      ? Math.max(
          0,
          Math.floor(now - Math.max(this.progressAt, this.rateLimitedUntil)),
        )
      : 0;
    return {
      trackedChats: new Set(rows.map((row) => row.chatId)).size,
      activeChats: new Set(
        rows.filter((row) => this.active(row)).map((row) => row.chatId),
      ).size,
      activeIndexes: rows.filter((row) => row.index && !row.index.paused)
        .length,
      activeCharts: rows.filter((row) => row.chart && !row.chart.paused).length,
      maxTrackedChats: 1000,
      maxActiveChats: this.maxActiveChats,
      queuedTelegramOperations: this.queuedTelegramOperations,
      telegramQueueIdleMs: idle,
      telegramRetryAfterMs: Math.max(0, Math.ceil(this.rateLimitedUntil - now)),
      telegramQueueStalled: idle >= STALL_MS,
      missingDeletePermissionChats: this.missingDeletePermission.size,
      restartSafePostRegistry: Boolean(this.registry),
      pendingPostDeletes: [...this.stalePosts.values()].reduce(
        (sum, rows) => sum + rows.length,
        0,
      ),
    };
  }

  current(chatId: number, threadId?: number): PostState {
    const row = this.chats.get(this.key(chatId, threadId));
    return row
      ? {
          ...(row.index ? { index: { ...row.index } } : {}),
          ...(row.chart
            ? {
                chart: {
                  ...row.chart,
                  ...(row.chart.instrument
                    ? { instrument: { ...row.chart.instrument } }
                    : {}),
                },
              }
            : {}),
          latestBotMessageId: row.latestBotMessageId,
          latestDeletedCommandId: row.latestDeletedCommandId,
        }
      : {};
  }

  trackedChats(): Array<{
    chatId: number;
    activeCharts: number;
    pausedCharts: number;
    activeIndexes: number;
    pausedIndexes: number;
    instruments: string[];
  }> {
    const grouped = new Map<
      number,
      {
        chatId: number;
        activeCharts: number;
        pausedCharts: number;
        activeIndexes: number;
        pausedIndexes: number;
        instruments: string[];
      }
    >();
    for (const row of this.chats.values()) {
      if (!row.index && !row.chart) continue;
      let group = grouped.get(row.chatId);
      if (!group) {
        group = {
          chatId: row.chatId,
          activeCharts: 0,
          pausedCharts: 0,
          activeIndexes: 0,
          pausedIndexes: 0,
          instruments: [],
        };
        grouped.set(row.chatId, group);
      }
      if (row.index)
        group[row.index.paused ? 'pausedIndexes' : 'activeIndexes']++;
      if (row.chart) {
        group[row.chart.paused ? 'pausedCharts' : 'activeCharts']++;
        if (row.chart.instrument) {
          const item = row.chart.instrument;
          const ticker =
            item.ticker +
            (item.provider === 'bybit' && item.market !== 'spot' ? '.P' : '');
          if (!group.instruments.includes(ticker))
            group.instruments.push(ticker);
        }
      }
    }
    return [...grouped.values()];
  }

  activeIndexes(): Array<{
    chatId: number;
    threadId?: number;
    messageId: number;
    kind: IndexKind;
  }> {
    return [...this.chats.values()]
      .filter((row) => row.index && !row.index.paused)
      .map((row) => ({
        chatId: row.chatId,
        threadId: row.threadId,
        messageId: row.index.messageId,
        kind: row.index.kind,
      }));
  }

  async setIndexPaused(
    chatId: number,
    paused: boolean,
    threadId?: number,
  ): Promise<void> {
    await this.serial(chatId, async () => {
      const row = this.chats.get(this.key(chatId, threadId));
      if (!row?.index) return;
      row.index.paused = paused;
      this.activityChanged(chatId, !paused);
    });
  }

  listCharts(): Array<
    {
      chatId: number;
      threadId?: number;
      messageId: number;
      revision: number;
    } & ChartPostMeta
  > {
    return [...this.chats.values()]
      .filter((row) => row.chart)
      .map((row) => ({
        chatId: row.chatId,
        threadId: row.threadId,
        ...this.current(row.chatId, row.threadId).chart,
      }));
  }

  async setChartPaused(
    chatId: number,
    paused: boolean,
    threadId?: number,
  ): Promise<void> {
    await this.serial(chatId, async () => {
      const chart = this.chats.get(this.key(chatId, threadId))?.chart;
      if (chart) chart.paused = paused;
      this.activityChanged(chatId, !paused && !!chart);
    });
  }

  async pauseChart(ctx: any, paused: boolean): Promise<void> {
    const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat?.id;
    const incoming = ctx.message ?? ctx.channelPost;
    const threadId =
      incoming?.message_thread_id ??
      ctx.callbackQuery?.message?.message_thread_id ??
      ctx.threadId;
    if (!Number.isSafeInteger(chatId)) return;
    this.telegram ||= ctx.telegram;
    await this.serial(chatId, async () => {
      const chart = this.chats.get(this.key(chatId, threadId))?.chart;
      if (
        !chart ||
        (ctx.callbackQuery?.message &&
          ctx.callbackQuery.message.message_id !== chart.messageId)
      )
        return;
      chart.paused = paused;
      this.activityChanged(chatId, !paused);
      try {
        await this.operation(() =>
          ctx.telegram.editMessageReplyMarkup(
            chatId,
            chart.messageId,
            undefined,
            this.chartKeyboard(chart),
          ),
        );
      } catch (error) {
        if (!this.notModified(error))
          throw this.failure('Telegram chart pause update failed', error);
      }
    });
  }

  async markBotPost(
    chatId: number,
    messageId: number,
    threadId?: number,
  ): Promise<void> {
    if (!this.validId(messageId)) return;
    await this.serial(chatId, async () => {
      this.row(chatId, threadId).latestBotMessageId = messageId;
    });
  }

  async text(ctx: any, text: string, extra: any = {}): Promise<any> {
    return this.post(ctx, 'index', text, extra);
  }

  async photo(ctx: any, png: Buffer, extra: any = {}): Promise<any> {
    return this.post(ctx, 'chart', png, extra);
  }

  bindTelegram(telegram: any): void {
    this.telegram = telegram;
  }

  async cleanupStalePosts(): Promise<void> {
    if (!this.telegram) return;
    const due = [...this.stalePosts.entries()].filter(([, rows]) =>
      rows.some(
        (row) =>
          row.retryAt <= Date.now() ||
          row.at < Date.now() - 48 * 60 * 60 * 1000,
      ),
    );
    for (const [chatId] of due.slice(0, 10)) {
      await this.serial(chatId, () => this.flushStalePosts(chatId));
    }
  }

  async discardOldChart(ctx: any): Promise<boolean> {
    const message = ctx.callbackQuery?.message;
    if (!this.validId(message?.message_id)) return false;
    const chatId = message.chat.id;
    this.telegram ||= ctx.telegram;
    return this.serial(chatId, async () => {
      if (this.isLivePost(chatId, message.message_id)) return false;
      this.rememberStalePost(chatId, message.message_id);
      this.checkpoint();
      return this.flushStalePosts(chatId, message.message_id);
    });
  }

  async removeCommand(ctx: any): Promise<boolean> {
    const chatId = ctx.chat?.id;
    const incoming = ctx.message ?? ctx.channelPost;
    const messageId = incoming?.message_id;
    const threadId = incoming?.message_thread_id;
    if (!Number.isSafeInteger(chatId) || !this.validId(messageId)) return false;
    return this.serial(chatId, async () => {
      try {
        await this.deleteMessage(ctx.telegram, chatId, messageId);
        this.row(chatId, threadId).latestDeletedCommandId = messageId;
        this.missingDeletePermission.delete(chatId);
        const failed = this.failedCommands.get(chatId) || [];
        this.failedCommands.delete(chatId);
        for (const command of failed) {
          if (
            command.messageId === messageId ||
            command.time < Date.now() - 48 * 60 * 60 * 1000
          )
            continue;
          try {
            await this.deleteMessage(ctx.telegram, chatId, command.messageId);
          } catch (error) {
            this.rememberFailedCommand(
              chatId,
              command.messageId,
              command.time,
              (command.failures ?? 1) + 1,
            );
            this.logger.warn(
              `Previous command could not be deleted (${this.safeTelegramError(
                error,
              )})`,
            );
          }
        }
        return true;
      } catch (error) {
        const time = Number.isFinite(incoming?.date)
          ? Math.min(Date.now(), incoming.date * 1000)
          : Date.now();
        this.rememberFailedCommand(chatId, messageId, time);
        this.logger.warn(
          `Incoming command could not be deleted (${this.safeTelegramError(
            error,
          )})`,
        );
        await this.checkDeletePermission(ctx);
        return false;
      }
    });
  }

  async adoptChart(
    chatId: number,
    messageId: number,
    threadId?: number,
  ): Promise<void> {
    if (!this.validId(messageId)) return;
    await this.serial(chatId, async () => {
      const row = this.row(chatId, threadId);
      if (row.chart) return;
      row.chart = { messageId, revision: 1, paused: true };
      row.latestBotMessageId = Math.max(row.latestBotMessageId || 0, messageId);
    });
  }

  async updateChart(
    ctx: any,
    png: Buffer,
    extra: any,
    expected: { messageId: number; revision: number },
    isCurrent: () => boolean,
  ): Promise<boolean> {
    const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat?.id;
    const threadId =
      (ctx.message ?? ctx.channelPost)?.message_thread_id ??
      ctx.callbackQuery?.message?.message_thread_id ??
      ctx.threadId;
    if (!Number.isSafeInteger(chatId)) return false;
    this.telegram ||= ctx.telegram;
    return this.serial(chatId, async () => {
      const current = () => {
        const chart = this.chats.get(this.key(chatId, threadId))?.chart;
        return (
          chart?.messageId === expected.messageId &&
          chart?.revision === expected.revision &&
          (!extra?.__background || !chart.paused) &&
          isCurrent()
        );
      };
      if (!current()) return false;
      try {
        const edited = await this.operation(async () => {
          if (!current()) return false;
          const { reply_markup, __chartMeta, __background, ...mediaOptions } =
            extra || {};
          await ctx.telegram.editMessageMedia(
            chatId,
            expected.messageId,
            undefined,
            {
              type: 'photo',
              media: Input.fromBuffer(png),
              ...mediaOptions,
            },
            {
              reply_markup: this.chartKeyboard(
                this.chats.get(this.key(chatId, threadId)).chart,
                reply_markup,
                __chartMeta,
              ),
            },
          );
          return true;
        });
        if (!edited) return false;
      } catch (error) {
        if (!this.notModified(error))
          throw this.failure('Telegram chart update failed', error);
      }
      this.updateChartMeta(chatId, threadId, extra?.__chartMeta);
      if (!extra?.__background) this.activateChart(chatId, threadId);
      // Cleanup can enqueue deletes. Release the global Telegram queue first,
      // while keeping the per-chat lock until cleanup finishes.
      await this.cleanAfterPublish(
        this.chats.get(this.key(chatId, threadId)),
        'chart',
      );
      return true;
    });
  }

  private async post(
    ctx: any,
    slot: 'index' | 'chart',
    content: string | Buffer,
    extra: any,
  ): Promise<any> {
    const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat?.id;
    const incoming = ctx.message ?? ctx.channelPost;
    const threadId =
      incoming?.message_thread_id ??
      ctx.callbackQuery?.message?.message_thread_id ??
      ctx.threadId;
    if (!Number.isSafeInteger(chatId))
      throw new Error('Telegram chat is unavailable');
    this.telegram ||= ctx.telegram;
    const {
      __reuseExisting,
      __activeIndexOnly,
      __indexKind,
      __chartMeta,
      __isCurrent,
      __background,
      ...options
    } = extra;
    const kind: IndexKind = __indexKind === 'moex' ? 'moex' : 'crypto';
    return this.serial(chatId, async () => {
      const isCurrent = () => {
        if (typeof __isCurrent === 'function' && !__isCurrent()) return false;
        const index = this.chats.get(this.key(chatId, threadId))?.index;
        return (
          !__activeIndexOnly ||
          !!(index && !index.paused && index.kind === kind)
        );
      };
      if (!isCurrent()) return;
      const cancelled = Symbol('cancelled');
      if (
        __activeIndexOnly &&
        !this.chats.get(this.key(chatId, threadId))?.index
      )
        return;
      const row = this.row(chatId, threadId);
      if (__activeIndexOnly && row.index?.paused) return;
      if (__activeIndexOnly && row.index?.kind !== kind) return;
      const previous = row[slot]?.messageId;
      const revision =
        slot === 'chart' ? (row.chart?.revision || 0) + 1 : undefined;
      if (
        previous &&
        (__reuseExisting ||
          (row.latestBotMessageId === previous &&
            (!incoming ||
              incoming.message_id === previous + 1 ||
              incoming.message_id === (row.latestDeletedCommandId || 0) + 1)))
      ) {
        try {
          const { reply_markup, ...mediaOptions } = options;
          const result = await this.operation(() => {
            if (!isCurrent()) return cancelled;
            if (slot === 'chart' && row.chart) row.chart.revision = revision;
            return slot === 'index'
              ? ctx.telegram.editMessageText(
                  chatId,
                  previous,
                  undefined,
                  content,
                  options,
                )
              : ctx.telegram.editMessageMedia(
                  chatId,
                  previous,
                  undefined,
                  {
                    type: 'photo',
                    media: Input.fromBuffer(content as Buffer),
                    ...mediaOptions,
                  },
                  { reply_markup },
                );
          });
          if (result === cancelled) return;
          if (slot === 'index') {
            row.index.lastText = content as string;
            row.index.kind = kind;
          } else
            row.chart = {
              messageId: previous,
              revision,
              ...this.chartMeta(__chartMeta),
              paused: false,
            };
          this.published(
            row,
            slot,
            !(__activeIndexOnly || __reuseExisting || __background),
          );
          await this.cleanAfterPublish(row, slot);
          return result;
        } catch (error) {
          if (this.notModified(error)) {
            if (slot === 'index') {
              row.index.lastText = content as string;
              row.index.kind = kind;
            } else
              row.chart = {
                messageId: previous,
                revision,
                ...this.chartMeta(__chartMeta),
                paused: false,
              };
            this.published(
              row,
              slot,
              !(__activeIndexOnly || __reuseExisting || __background),
            );
            await this.cleanAfterPublish(row, slot);
            return { message_id: previous };
          }
          if (!this.uneditable(error))
            throw this.failure('Telegram post update failed', error);
        }
      }
      let result: any;
      try {
        const sendOptions = {
          ...options,
          ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
        };
        result = await this.operation(() => {
          if (!isCurrent()) return cancelled;
          if (slot === 'chart' && row.chart) row.chart.revision = revision;
          return slot === 'index'
            ? ctx.telegram.sendMessage(chatId, content, sendOptions)
            : ctx.telegram.sendPhoto(
                chatId,
                Input.fromBuffer(content as Buffer),
                sendOptions,
              );
        });
      } catch (error) {
        throw this.failure('Telegram post send failed', error);
      }
      if (result === cancelled) return;
      if (!this.validId(result?.message_id))
        throw new Error('Telegram returned no message identifier');
      if (slot === 'index')
        row.index = {
          messageId: result.message_id,
          paused: row.index?.paused ?? false,
          lastText: content as string,
          kind,
        };
      else
        row.chart = {
          messageId: result.message_id,
          revision,
          ...this.chartMeta(__chartMeta),
          paused: false,
        };
      row.latestBotMessageId = result.message_id;
      this.published(
        row,
        slot,
        !(__activeIndexOnly || __reuseExisting || __background),
      );
      await this.cleanAfterPublish(row, slot, previous);
      return result;
    });
  }

  private key(chatId: number, threadId?: number): string {
    return `${chatId}:${threadId ?? ''}`;
  }

  private async cleanAfterPublish(
    row: StoredChat,
    slot: 'index' | 'chart',
    previous?: number,
  ): Promise<void> {
    const current = row[slot]?.messageId;
    if (previous && previous !== current)
      this.rememberStalePost(row.chatId, previous);
    if (slot === 'chart' && row.chart?.instrument) {
      const instrument = row.chart.instrument;
      for (const other of this.chats.values()) {
        const old = other.chart?.instrument;
        if (
          other !== row &&
          other.chatId === row.chatId &&
          old &&
          old.provider === instrument.provider &&
          old.market === instrument.market &&
          old.ticker === instrument.ticker
        ) {
          this.rememberStalePost(row.chatId, other.chart.messageId);
          delete other.chart;
        }
      }
    }
    // Save the new ID and the removal queue before making another Telegram call.
    this.checkpoint();
    await this.flushStalePosts(row.chatId);
  }

  private isLivePost(chatId: number, messageId: number): boolean {
    return [...this.chats.values()].some(
      (row) =>
        row.chatId === chatId &&
        (row.chart?.messageId === messageId ||
          row.index?.messageId === messageId),
    );
  }

  private rememberStalePost(chatId: number, messageId: number): void {
    if (!this.validId(messageId)) return;
    if (!this.stalePosts.has(chatId) && this.stalePosts.size >= 1000)
      this.stalePosts.delete(this.stalePosts.keys().next().value);
    const rows = this.stalePosts.get(chatId) || [];
    if (!rows.some((row) => row.messageId === messageId))
      rows.push({ messageId, at: Date.now(), retryAt: 0 });
    this.stalePosts.set(chatId, rows.slice(-20));
  }

  private async flushStalePosts(
    chatId: number,
    requestedId?: number,
  ): Promise<boolean> {
    if (!this.telegram) return false;
    const rows = this.stalePosts.get(chatId);
    if (!rows) return false;
    let removed = false;
    let attempted = 0;
    for (const row of [...rows]) {
      if (
        this.isLivePost(chatId, row.messageId) ||
        row.at < Date.now() - 48 * 60 * 60 * 1000
      ) {
        rows.splice(rows.indexOf(row), 1);
        continue;
      }
      if (row.retryAt > Date.now() || attempted >= 10) continue;
      attempted++;
      try {
        await this.deleteMessage(this.telegram, chatId, row.messageId);
        if (row.messageId === requestedId) removed = true;
        rows.splice(rows.indexOf(row), 1);
      } catch (error) {
        row.failures = (row.failures ?? 0) + 1;
        if (row.failures >= DELETE_ATTEMPTS) {
          rows.splice(rows.indexOf(row), 1);
          this.logger.warn('Stopped retrying obsolete post deletion');
        } else {
          row.retryAt =
            Date.now() +
            (error?.response?.error_code === 403
              ? 30
              : row.failures === 1
              ? 1
              : 5) *
              60_000;
          this.logger.warn(
            `Superseded bot post could not be deleted (${this.safeTelegramError(
              error,
            )})`,
          );
        }
      }
    }
    if (!rows.length) this.stalePosts.delete(chatId);
    return removed;
  }

  private checkpoint(): void {
    if (!this.registry) return;
    this.registry.write({
      version: 1,
      chats: [...this.chats.values()],
      activeOrder: [...this.activeOrder.keys()],
      stalePosts: [...this.stalePosts.entries()],
      failedCommands: [...this.failedCommands.entries()],
    });
  }

  private restore(value: any): void {
    if (value === undefined) return;
    const invalid = () => {
      throw new Error('Invalid bot post registry');
    };
    if (
      value?.version !== 1 ||
      !Array.isArray(value.chats) ||
      value.chats.length > 1000
    )
      invalid();
    for (const row of value.chats) {
      if (
        !Number.isSafeInteger(row?.chatId) ||
        !row.chatId ||
        (row.threadId !== undefined && !this.validId(row.threadId)) ||
        (row.index &&
          (!this.validId(row.index.messageId) ||
            !['crypto', 'moex'].includes(row.index.kind) ||
            typeof row.index.paused !== 'boolean' ||
            (row.index.lastText !== undefined &&
              (typeof row.index.lastText !== 'string' ||
                row.index.lastText.length > 4096)))) ||
        (row.chart &&
          (!this.validId(row.chart.messageId) ||
            !this.validId(row.chart.revision) ||
            typeof row.chart.paused !== 'boolean' ||
            (row.chart.instrument &&
              !this.validInstrument(row.chart.instrument)) ||
            (row.chart.timeframe &&
              !CHART_TIMEFRAMES.some(
                (frame) => frame.key === row.chart.timeframe,
              )))) ||
        (row.latestBotMessageId !== undefined &&
          !this.validId(row.latestBotMessageId)) ||
        (row.latestDeletedCommandId !== undefined &&
          !this.validId(row.latestDeletedCommandId))
      )
        invalid();
      this.chats.set(this.key(row.chatId, row.threadId), {
        chatId: row.chatId,
        threadId: row.threadId,
        ...(row.index ? { index: { ...row.index } } : {}),
        ...(row.chart ? { chart: { ...row.chart } } : {}),
        latestBotMessageId: row.latestBotMessageId,
        latestDeletedCommandId: row.latestDeletedCommandId,
      });
    }
    for (const [chatId, rows] of value.stalePosts || []) {
      if (
        !Number.isSafeInteger(chatId) ||
        !chatId ||
        !Array.isArray(rows) ||
        rows.length > 20 ||
        rows.some(
          (row) =>
            !this.validId(row?.messageId) ||
            !Number.isFinite(row.at) ||
            !Number.isFinite(row.retryAt) ||
            !this.validFailures(row.failures),
        )
      )
        invalid();
      this.stalePosts.set(chatId, rows);
    }
    if (this.stalePosts.size > 1000) invalid();
    for (const [chatId, commands] of value.failedCommands || []) {
      if (
        !Number.isSafeInteger(chatId) ||
        !chatId ||
        !Array.isArray(commands) ||
        commands.length > 20 ||
        commands.some(
          (command) =>
            !this.validId(command?.messageId) ||
            !Number.isFinite(command.time) ||
            !this.validFailures(command.failures),
        )
      )
        invalid();
      this.failedCommands.set(chatId, commands);
    }
    if (
      this.failedCommands.size > 1000 ||
      !Array.isArray(value.activeOrder) ||
      value.activeOrder.length > 1000
    )
      invalid();
    for (const chatId of value.activeOrder) {
      if (!Number.isSafeInteger(chatId) || !chatId) invalid();
      this.activityChanged(chatId, true);
    }
    for (const row of this.chats.values())
      this.activityChanged(row.chatId, false);
  }

  private active(row: StoredChat): boolean {
    return !!(
      (row.index && !row.index.paused) ||
      (row.chart && !row.chart.paused)
    );
  }

  private published(
    row: StoredChat,
    slot: 'index' | 'chart',
    manual: boolean,
  ): void {
    if (!manual) return;
    if (slot === 'index' && row.index) row.index.paused = false;
    this.activityChanged(row.chatId, true);
  }

  private activateChart(chatId: number, threadId?: number): void {
    const chart = this.chats.get(this.key(chatId, threadId))?.chart;
    if (!chart || chart.paused) return;
    this.activityChanged(chatId, true);
  }

  private activityChanged(chatId: number, touch: boolean): void {
    const hasActive = [...this.chats.values()].some(
      (row) => row.chatId === chatId && this.active(row),
    );
    if (!hasActive) {
      this.activeOrder.delete(chatId);
      return;
    }
    if (!touch && this.activeOrder.has(chatId)) return;
    this.activeOrder.delete(chatId);
    this.activeOrder.set(chatId, true);
    while (this.activeOrder.size > this.maxActiveChats) {
      const oldest = this.activeOrder.keys().next().value as number;
      this.activeOrder.delete(oldest);
      for (const row of this.chats.values()) {
        if (row.chatId !== oldest) continue;
        if (row.index && !row.index.paused) {
          row.index.paused = true;
          this.queuePausedKeyboard(row, 'index');
        }
        if (row.chart && !row.chart.paused) {
          row.chart.paused = true;
          this.queuePausedKeyboard(row, 'chart');
        }
      }
    }
  }

  private queuePausedKeyboard(row: StoredChat, slot: 'index' | 'chart'): void {
    if (!this.telegram) return;
    const chatId = row.chatId;
    const threadId = row.threadId;
    const messageId = row[slot]?.messageId;
    void this.operation(async () => {
      const current = this.chats.get(this.key(chatId, threadId));
      if (!current?.[slot]?.paused || current[slot].messageId !== messageId)
        return;
      const resume = {
        text: '▶ Продолжить обновление',
        callback_data: `${slot === 'index' ? 'index' : 'chart'}:resume`,
      };
      const buttons: any[][] = [];
      if (slot === 'chart' && current.chart.instrument) {
        const { instrument, timeframe } = current.chart;
        buttons.push(
          CHART_TIMEFRAMES.map((item) => ({
            text: `${item.key === timeframe ? '✓ ' : ''}${item.label}`,
            callback_data: `chart:${instrument.provider}:${instrument.market}:${instrument.ticker}:${item.key}`,
          })),
        );
      }
      buttons.push([resume]);
      await this.telegram.editMessageReplyMarkup(chatId, messageId, undefined, {
        ...(slot === 'index'
          ? indexKeyboard(true, current.index.kind, current.index.lastText)
          : { inline_keyboard: buttons }),
      });
    }).catch(() =>
      this.logger.warn('Paused bot post keyboard could not be updated'),
    );
  }

  private chartMeta(meta?: ChartPostMeta): ChartPostMeta {
    return {
      ...(this.validInstrument(meta?.instrument)
        ? { instrument: { ...meta.instrument } }
        : {}),
      ...(meta?.timeframe ? { timeframe: meta.timeframe } : {}),
      ...(Number.isFinite(meta?.imageCreatedAt)
        ? { imageCreatedAt: meta.imageCreatedAt }
        : {}),
      ...(Number.isFinite(meta?.barTime) ? { barTime: meta.barTime } : {}),
    };
  }

  private updateChartMeta(
    chatId: number,
    threadId: number | undefined,
    meta?: ChartPostMeta,
  ): void {
    const chart = this.chats.get(this.key(chatId, threadId))?.chart;
    if (!chart || !meta) return;
    const copied = this.chartMeta(meta);
    if (copied.instrument) chart.instrument = copied.instrument;
    if (meta.timeframe) chart.timeframe = meta.timeframe;
    if (Number.isFinite(meta.imageCreatedAt))
      chart.imageCreatedAt = meta.imageCreatedAt;
    if (Number.isFinite(meta.barTime)) chart.barTime = meta.barTime;
  }

  private validInstrument(
    instrument?: MarketInstrument,
  ): instrument is MarketInstrument {
    return (
      !!instrument &&
      ['bybit', 'tbank'].includes(instrument.provider) &&
      ['spot', 'linear', 'inverse', 'share', 'future', 'etf'].includes(
        instrument.market,
      ) &&
      typeof instrument.ticker === 'string' &&
      /^[A-Z0-9._-]{1,60}$/i.test(instrument.ticker) &&
      typeof instrument.uid === 'string' &&
      typeof instrument.name === 'string' &&
      typeof instrument.currency === 'string' &&
      Number.isFinite(instrument.minPriceIncrement) &&
      instrument.minPriceIncrement >= 0
    );
  }

  private chartKeyboard(
    chart: ChartPostMeta,
    supplied?: any,
    meta?: ChartPostMeta,
  ): any {
    const rows: any[][] = [];
    const suppliedRow = supplied?.inline_keyboard?.[0];
    if (
      Array.isArray(suppliedRow) &&
      suppliedRow.some((button) =>
        /^chart:(bybit|tbank):/.test(button.callback_data || ''),
      )
    )
      rows.push(suppliedRow);
    else {
      const instrument = this.chartMeta(meta).instrument || chart.instrument;
      const timeframe = meta?.timeframe || chart.timeframe;
      if (instrument)
        rows.push(
          CHART_TIMEFRAMES.map((item) => ({
            text: `${item.key === timeframe ? '✓ ' : ''}${item.label}`,
            callback_data: `chart:${instrument.provider}:${instrument.market}:${instrument.ticker}:${item.key}`,
          })),
        );
    }
    rows.push([
      {
        text: chart.paused ? '▶ Продолжить обновление' : '⏸ Пауза обновления',
        callback_data: chart.paused ? 'chart:resume' : 'chart:pause',
      },
    ]);
    return { inline_keyboard: rows };
  }

  private safeTelegramError(error: any): string {
    const code = Number.isSafeInteger(error?.response?.error_code)
      ? error.response.error_code
      : 'unknown';
    const description = String(error?.response?.description || 'unavailable')
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
      .replace(/\b(?:bot)?\d{5,}:[A-Za-z0-9_-]+\b/g, '[token]')
      .replace(/[\r\n\x00-\x1f]/g, ' ')
      .slice(0, 160);
    return `${code}: ${description}`;
  }

  private async checkDeletePermission(ctx: any): Promise<void> {
    const chatId = ctx.chat?.id;
    if (
      !['group', 'supergroup'].includes(ctx.chat?.type) ||
      this.deletePermissionChecked.has(chatId) ||
      typeof ctx.telegram?.getChatMember !== 'function'
    )
      return;
    if (this.deletePermissionChecked.size >= 1000) {
      const oldest = this.deletePermissionChecked.values().next().value;
      this.deletePermissionChecked.delete(oldest);
      this.missingDeletePermission.delete(oldest);
    }
    this.deletePermissionChecked.add(chatId);
    try {
      let botId = ctx.botInfo?.id;
      if (!this.validId(botId)) {
        if (typeof ctx.telegram.getMe !== 'function') return;
        const bot: any = await this.operation(() => ctx.telegram.getMe());
        botId = bot?.id;
      }
      if (!this.validId(botId)) return;
      const membership: any = await this.operation(() =>
        ctx.telegram.getChatMember(chatId, botId),
      );
      const role = [
        'creator',
        'administrator',
        'member',
        'restricted',
        'left',
        'kicked',
      ].includes(membership?.status)
        ? membership.status
        : 'unknown';
      const permission =
        typeof membership?.can_delete_messages === 'boolean'
          ? String(membership.can_delete_messages)
          : 'unspecified';
      this.logger.warn(
        `Telegram delete permission: role=${role}, can_delete_messages=${permission}`,
      );
      const canDelete =
        membership?.status === 'creator' ||
        (membership?.status === 'administrator' &&
          (membership.can_delete_messages === true ||
            ctx.chat.type === 'group'));
      if (!canDelete && typeof membership?.status === 'string')
        this.missingDeletePermission.add(chatId);
    } catch {
      this.logger.warn('Telegram delete permission could not be verified');
    }
  }

  private rememberFailedCommand(
    chatId: number,
    messageId: number,
    time: number,
    failures = 1,
  ): void {
    if (!this.failedCommands.has(chatId) && this.failedCommands.size >= 1000)
      this.failedCommands.delete(this.failedCommands.keys().next().value);
    const previous = this.failedCommands.get(chatId) || [];
    const existing = previous.find(
      (command) => command.messageId === messageId,
    );
    if (existing) failures = (existing.failures ?? 1) + 1;
    const commands = previous.filter(
      (command) =>
        command.messageId !== messageId &&
        command.time >= Date.now() - 48 * 60 * 60 * 1000,
    );
    if (failures < DELETE_ATTEMPTS && time >= Date.now() - 48 * 60 * 60 * 1000)
      commands.push({ messageId, time, failures });
    if (commands.length) this.failedCommands.set(chatId, commands.slice(-20));
    else this.failedCommands.delete(chatId);
  }

  private validFailures(value?: number): boolean {
    return (
      value === undefined ||
      (Number.isInteger(value) && value >= 0 && value < DELETE_ATTEMPTS)
    );
  }

  private async deleteMessage(
    telegram: any,
    chatId: number,
    messageId: number,
  ): Promise<void> {
    try {
      // Deletions have their own bounded retries, including rate limits.
      await this.operation(
        // The shared client sees Telegram errors even when the webhook is open.
        () => (this.telegram ?? telegram).deleteMessage(chatId, messageId),
        false,
      );
    } catch (error) {
      if (
        error?.response?.error_code === 400 &&
        /message to delete not found/i.test(error.response.description || '')
      )
        return;
      throw error;
    }
  }

  private validId(value: unknown): value is number {
    return (
      typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    );
  }

  private row(chatId: number, threadId?: number): StoredChat {
    const key = this.key(chatId, threadId);
    let row = this.chats.get(key);
    if (!row) {
      row = { chatId, threadId };
      if (this.chats.size >= 1000) {
        const oldestKey = this.chats.keys().next().value;
        const oldest = this.chats.get(oldestKey);
        if (oldest?.chart)
          this.rememberStalePost(oldest.chatId, oldest.chart.messageId);
        if (oldest?.index)
          this.rememberStalePost(oldest.chatId, oldest.index.messageId);
        this.chats.delete(oldestKey);
        if (oldest) this.activityChanged(oldest.chatId, false);
      }
      this.chats.set(key, row);
    }
    return row;
  }

  private serial<T>(chatId: number, work: () => Promise<T>): Promise<T> {
    const pending = (this.queues.get(chatId) || Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        try {
          return await work();
        } finally {
          this.checkpoint();
        }
      });
    this.queues.set(chatId, pending);
    void pending
      .finally(() => {
        if (this.queues.get(chatId) === pending) this.queues.delete(chatId);
      })
      .catch(() => undefined);
    return pending;
  }

  private operation<T>(
    work: () => Promise<T>,
    retryRateLimit = true,
  ): Promise<T> {
    if (!this.queuedTelegramOperations) this.progressAt = performance.now();
    this.queuedTelegramOperations++;
    const pending = this.telegramQueue
      .catch(() => undefined)
      .then(async () => {
        for (let attempt = 0; ; attempt++) {
          const wait = this.nextTelegramAt - Date.now();
          if (wait > 0) await new Promise((done) => setTimeout(done, wait));
          this.nextTelegramAt = Date.now() + 140;
          this.progressAt = performance.now();
          try {
            return await work();
          } catch (error) {
            if (error?.response?.error_code !== 429) throw error;
            const retryAfter = Number(error.response.parameters?.retry_after);
            const delay =
              Number.isFinite(retryAfter) && retryAfter > 0
                ? Math.min(retryAfter, 86400) * 1000
                : 1000;
            this.nextTelegramAt = Math.max(
              this.nextTelegramAt,
              Date.now() + delay,
            );
            this.rateLimitedUntil = performance.now() + delay;
            if (!retryRateLimit || attempt >= 1) throw error;
          }
        }
      });
    const tracked = pending.finally(() => {
      this.queuedTelegramOperations--;
      this.progressAt = performance.now();
    });
    this.telegramQueue = tracked;
    return tracked;
  }

  private notModified(error: any): boolean {
    return (
      error?.response?.error_code === 400 &&
      /message is not modified/i.test(error.response.description || '')
    );
  }

  private failure(
    message: string,
    error: any,
  ): Error & { telegramCode?: number } {
    const failure: Error & { telegramCode?: number } = new Error(message);
    if (Number.isSafeInteger(error?.response?.error_code))
      failure.telegramCode = error.response.error_code;
    return failure;
  }

  private uneditable(error: any): boolean {
    return (
      error?.response?.error_code === 400 &&
      /message to edit not found|message can.t be edited|message_id_invalid|message identifier is not specified/i.test(
        error.response.description || '',
      )
    );
  }
}
