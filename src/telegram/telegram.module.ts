import { Module } from '@nestjs/common';
import { TelegramService } from './telegram.service';
// import { TelegramController } from './telegram.controller';
import { TelegrafModule } from 'nestjs-telegraf';
// import * as LocalSession from 'telegraf-session-local';
import { TasksModule } from '../tasks/tasks.module';
import { options } from './telegram-config.factory';
import { BybitMarketService } from '../market/bybit-market.service';
import { TBankMarketService } from '../market/tbank-market.service';
import { ChartService } from '../charts/chart.service';
import { ChartTelegramService } from './chart-telegram.service';
import { BotPostsService } from './bot-posts.service';
import { IndexWidgetService } from './index-widget.service';
import { ChartRefreshService } from './chart-refresh.service';
import { MoexMarketService } from '../market/moex-market.service';
import { UsageStatsService } from './usage-stats.service';
import { AdminStatsService } from './admin-stats.service';

@Module({
  imports: [TelegrafModule.forRootAsync(options()), TasksModule],
  // controllers: [TelegramController],
  providers: [
    TelegramService,
    BybitMarketService,
    TBankMarketService,
    ChartService,
    ChartTelegramService,
    BotPostsService,
    IndexWidgetService,
    ChartRefreshService,
    MoexMarketService,
    UsageStatsService,
    AdminStatsService,
  ],
  exports: [ChartService, BotPostsService],
})
export class TelegramModule {}
