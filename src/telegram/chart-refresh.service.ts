import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectBot } from 'nestjs-telegraf';
import { Telegraf } from 'telegraf';
import { ChartService } from '../charts/chart.service';
import { CHART_TIMEFRAMES } from '../charts/chart.types';
import { BotPostsService } from './bot-posts.service';
import { chartKeyboard } from './chart-telegram.service';

@Injectable()
export class ChartRefreshService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChartRefreshService.name);
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private stopped = false;

  constructor(
    private readonly charts: ChartService,
    private readonly posts: BotPostsService,
    @InjectBot() private readonly bot: Telegraf,
  ) {}

  onModuleInit() {
    this.posts.bindTelegram?.(this.bot.telegram);
    this.timer = setInterval(() => {
      void this.refresh().catch(() =>
        this.logger.warn('Chart refresh unavailable'),
      );
    }, 30000);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  async refresh() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      await this.posts.cleanupStalePosts?.();
      for (const row of this.posts.listCharts()) {
        if (this.stopped) break;
        if (
          row.paused ||
          !row.instrument ||
          !row.timeframe ||
          !row.imageCreatedAt
        )
          continue;
        const seconds = CHART_TIMEFRAMES.find(
          (frame) => frame.key === row.timeframe,
        ).seconds;
        if (
          Math.floor(Date.now() / (seconds * 1000)) <=
          Math.floor(row.imageCreatedAt / (seconds * 1000))
        )
          continue;
        try {
          const image = await this.charts.get(row.instrument, row.timeframe);
          if (image.createdAt === row.imageCreatedAt) continue;
          if (row.barTime !== undefined && image.barTime === row.barTime)
            continue;
          const fresh = () => {
            const state = this.posts.current(row.chatId, row.threadId).chart;
            return (
              state &&
              !state.paused &&
              state.revision === row.revision &&
              state.timeframe === row.timeframe
            );
          };
          await this.posts.updateChart(
            {
              chat: { id: row.chatId },
              threadId: row.threadId,
              telegram: this.bot.telegram,
            },
            image.png,
            {
              caption: image.caption,
              parse_mode: 'HTML',
              __background: true,
              reply_markup: chartKeyboard(row.instrument, row.timeframe),
              __chartMeta: {
                instrument: row.instrument,
                timeframe: row.timeframe,
                imageCreatedAt: image.createdAt,
                barTime: image.barTime,
              },
            },
            { messageId: row.messageId, revision: row.revision },
            fresh,
          );
        } catch {
          this.logger.warn('One chart could not be refreshed');
        }
      }
    } finally {
      this.busy = false;
    }
  }
}
