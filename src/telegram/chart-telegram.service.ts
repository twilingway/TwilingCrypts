import { Injectable, Logger } from '@nestjs/common';
import { Action, Ctx, Update } from 'nestjs-telegraf';
import { Context } from 'telegraf';
import { ChartService } from '../charts/chart.service';
import {
  CHART_TIMEFRAMES,
  ChartTimeframe,
  MarketInstrument,
  isChartTimeframe,
} from '../charts/chart.types';
import { BotPostsService } from './bot-posts.service';
import { validInstrumentQuery } from '../market/instrument-search';

const CALLBACK =
  /^chart:(bybit|tbank):(spot|linear|inverse|share|future|etf):([A-Z0-9._-]{1,24}):(5m|15m|30m|1h|4h|1d)$/;
const PICK =
  /^(?:pick|quote):(bybit|tbank):(spot|linear|inverse|share|future|etf):([A-Z0-9._-]{1,24}):(5m|15m|30m|1h|4h|1d)$/;

export function chartKeyboard(
  instrument: MarketInstrument,
  selected: ChartTimeframe,
  paused = false,
) {
  return {
    inline_keyboard: [
      CHART_TIMEFRAMES.map((item) => ({
        text: `${item.key === selected ? '✓ ' : ''}${item.label}`,
        callback_data: `chart:${instrument.provider}:${instrument.market}:${instrument.ticker}:${item.key}`,
      })),
      [
        {
          text: paused ? '▶ Продолжить обновление' : '⏸ Пауза обновления',
          callback_data: paused ? 'chart:resume' : 'chart:pause',
        },
      ],
    ],
  };
}

export function parseChartRequest(
  text: string,
): { ticker: string; timeframe: ChartTimeframe } | null {
  const match =
    /^!(.+?)(?:\s+(5m|15m|30m|1h|4h|1d|5м|15м|30м|1ч|4ч|1д))?$/i.exec(
      text.trim(),
    );
  if (!match || !validInstrumentQuery(match[1])) return null;
  const timeframe = (match[2] || '1h')
    .toLowerCase()
    .replace('м', 'm')
    .replace('ч', 'h')
    .replace('д', 'd');
  return isChartTimeframe(timeframe)
    ? { ticker: match[1].toUpperCase(), timeframe }
    : null;
}

@Update()
@Injectable()
export class ChartTelegramService {
  private readonly logger = new Logger(ChartTelegramService.name);
  private readonly requested = new Map<string, number>();
  private readonly shows = new Map<string, number>();
  private sequence = 0;

  constructor(
    private readonly charts: ChartService,
    private readonly posts: BotPostsService,
  ) {}

  async search(ctx: Context, query: string) {
    return this.show(ctx, `!${query.replace(/^!/, '')}`, undefined, true);
  }

  async show(
    ctx: Context,
    text: string,
    selected?: Pick<MarketInstrument, 'provider' | 'market' | 'ticker'>,
    searchOnly = false,
  ): Promise<boolean> {
    const incoming =
      ctx.message ?? ctx.channelPost ?? ctx.callbackQuery?.message;
    const request = parseChartRequest(text);
    if (!request) {
      await ctx.reply(
        'Напишите !BTC, !ВТБ или !SBER 15m. Поиск по названию: /search Газпром.',
      );
      return false;
    }
    const showKey = `${ctx.chat.id}:${
      incoming && 'message_thread_id' in incoming
        ? incoming.message_thread_id
        : ''
    }`;
    const version = ++this.sequence;
    this.shows.set(showKey, version);
    const old = this.posts.current(
      ctx.chat.id,
      incoming && 'message_thread_id' in incoming
        ? incoming.message_thread_id
        : undefined,
    ).chart;
    if (old) this.requested.delete(`${ctx.chat.id}:${old.messageId}`);
    try {
      await ctx.sendChatAction('upload_photo');
      const instrument = searchOnly
        ? null
        : selected
        ? await this.charts.resolveExact(
            selected.provider,
            selected.market,
            selected.ticker,
          )
        : await this.charts.resolve(request.ticker);
      if (!instrument) {
        const results = await this.charts.search(request.ticker);
        if (this.shows.get(showKey) !== version) {
          await this.posts.removeCommand(ctx);
          return false;
        }
        const labels: Record<string, string> = {
          share: 'акция',
          etf: 'фонд',
          future: 'фьючерс',
          spot: 'Bybit spot',
          linear: 'Bybit perpetual',
          inverse: 'Bybit inverse',
        };
        const message = await ctx.reply(
          results.length
            ? 'Выберите инструмент:'
            : 'Ничего не найдено. Попробуйте другое название или тикер: /search ВТБ.',
          {
            ...('message_thread_id' in (incoming || {})
              ? { message_thread_id: (incoming as any).message_thread_id }
              : {}),
            ...(results.length
              ? {
                  reply_markup: {
                    inline_keyboard: results.map((item) => [
                      {
                        text: `${item.ticker} · ${item.name.slice(0, 40)} · ${
                          labels[item.market]
                        }`,
                        callback_data: `pick:${item.provider}:${item.market}:${item.ticker}:${request.timeframe}`,
                      },
                    ]),
                  },
                }
              : {}),
          },
        );
        await this.posts.markBotPost(
          ctx.chat.id,
          message.message_id,
          incoming && 'message_thread_id' in incoming
            ? incoming.message_thread_id
            : undefined,
        );
        await this.posts.removeCommand(ctx);
        return false;
      }
      const image = await this.charts.get(instrument, request.timeframe);
      if (this.shows.get(showKey) !== version) {
        await this.posts.removeCommand(ctx);
        return false;
      }
      await this.posts.photo(ctx, image.png, {
        caption: image.caption,
        parse_mode: 'HTML',
        reply_markup: chartKeyboard(instrument, request.timeframe),
        __chartMeta: {
          instrument,
          timeframe: request.timeframe,
          imageCreatedAt: image.createdAt,
          barTime: image.barTime,
        },
        __isCurrent: () => this.shows.get(showKey) === version,
      });
      await this.posts.removeCommand(ctx);
      this.charts.warm(instrument);
      return true;
    } catch {
      if (this.shows.get(showKey) !== version) {
        await this.posts.removeCommand(ctx);
        return false;
      }
      this.logger.warn(
        'Chart request failed; credentials and request details omitted',
      );
      await ctx.reply(
        searchOnly
          ? 'Поиск временно недоступен. Попробуйте немного позже.'
          : 'Не удалось получить график. Попробуйте ещё раз немного позже.',
      );
      return false;
    } finally {
      if (this.shows.get(showKey) === version) this.shows.delete(showKey);
    }
  }

  @Action(PICK)
  async pickInstrument(@Ctx() ctx: Context) {
    const query = ctx.callbackQuery;
    if (
      !query ||
      !('data' in query) ||
      !query.message ||
      ('from' in query.message &&
        query.message.from &&
        query.message.from.id !== ctx.botInfo?.id)
    )
      return;
    const match = PICK.exec(query.data);
    if (!match) return;
    await ctx.answerCbQuery();
    const shown = await this.show(ctx, `!${match[3]} ${match[4]}`, {
      provider: match[1] as MarketInstrument['provider'],
      market: match[2] as MarketInstrument['market'],
      ticker: match[3],
    });
    if (shown && query.data.startsWith('pick:')) {
      try {
        await ctx.telegram.deleteMessage(
          query.message.chat.id,
          query.message.message_id,
        );
      } catch {
        // A second click may have already removed this picker.
      }
    }
  }

  @Action(CALLBACK)
  async changeTimeframe(@Ctx() ctx: Context) {
    const query = ctx.callbackQuery;
    if (!query || !('data' in query) || !query.message) return;
    const match = CALLBACK.exec(query.data);
    if (!match) return;
    const chatId = query.message.chat.id;
    const threadId =
      'message_thread_id' in query.message
        ? query.message.message_thread_id
        : undefined;
    if (
      !this.posts.current(chatId, threadId)?.chart &&
      'photo' in query.message &&
      (query.message.from?.id === ctx.botInfo?.id ||
        query.message.chat.type === 'channel')
    ) {
      await this.posts.adoptChart(chatId, query.message.message_id, threadId);
    }
    const current = this.posts.current(chatId, threadId);
    if (current?.chart?.messageId !== query.message.message_id) {
      const removed =
        'photo' in query.message &&
        (query.message.from?.id === ctx.botInfo?.id ||
          query.message.chat.type === 'channel') &&
        (await this.posts.discardOldChart(ctx));
      await ctx.answerCbQuery(
        removed
          ? 'Старый график удалён. Используйте последний график.'
          : 'Этот график уже заменён. Запросите инструмент снова.',
      );
      return;
    }
    await ctx.answerCbQuery();
    const key = `${chatId}:${query.message.message_id}`;
    const version = ++this.sequence;
    this.requested.set(key, version);
    try {
      const instrument = await this.charts.resolveExact(
        match[1],
        match[2],
        match[3],
      );
      if (!instrument) throw new Error('Unknown instrument');
      const timeframe = match[4] as ChartTimeframe;
      const image = await this.charts.get(instrument, timeframe);
      if (
        this.requested.get(key) !== version ||
        this.posts.current(chatId, threadId)?.chart?.messageId !==
          query.message.message_id
      )
        return;
      await this.posts.updateChart(
        ctx,
        image.png,
        {
          caption: image.caption,
          parse_mode: 'HTML',
          reply_markup: chartKeyboard(
            instrument,
            timeframe,
            current.chart.paused,
          ),
          __chartMeta: {
            instrument,
            timeframe,
            imageCreatedAt: image.createdAt,
            barTime: image.barTime,
          },
        },
        {
          messageId: query.message.message_id,
          revision: current.chart.revision,
        },
        () => this.requested.get(key) === version,
      );
    } catch (error) {
      if (
        !String(error?.description || '').includes('message is not modified')
      ) {
        this.logger.warn('Timeframe change failed; keeping existing chart');
      }
    } finally {
      if (this.requested.get(key) === version) this.requested.delete(key);
    }
  }

  @Action(/^chart:(pause|resume)$/)
  async toggleUpdates(@Ctx() ctx: Context) {
    const query = ctx.callbackQuery;
    if (!query || !('data' in query) || !query.message) return;
    const chatId = query.message.chat.id;
    const threadId =
      'message_thread_id' in query.message
        ? query.message.message_thread_id
        : undefined;
    const state = this.posts.current(chatId, threadId).chart;
    if (
      !state ||
      state.messageId !== query.message.message_id ||
      !state.instrument ||
      !state.timeframe
    ) {
      await ctx.answerCbQuery('Сначала выберите таймфрейм графика.');
      return;
    }
    await ctx.answerCbQuery();
    const paused = query.data === 'chart:pause';
    await this.posts.pauseChart(ctx, paused);
  }
}
