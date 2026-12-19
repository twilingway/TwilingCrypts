import { Controller, Get } from '@nestjs/common';
import { AppService } from './app.service';
import { TasksService } from './tasks/tasks.service';
import { ChartService } from './charts/chart.service';
import { BotPostsService } from './telegram/bot-posts.service';

@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    private readonly tasksService: TasksService,
    private readonly charts: ChartService,
    private readonly posts: BotPostsService,
  ) {}

  @Get('health')
  getHealth() {
    const updates = this.posts.stats();
    return {
      status: updates.telegramQueueStalled ? 'degraded' : 'ok',
      feeds: {
        coinmarketcap: this.tasksService.currencyCoinmarketcap.length,
      },
      cryptoProvider: 'Bybit',
      charts: this.charts.stats(),
      updates,
    };
  }

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }
}
