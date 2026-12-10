import { Controller, Get } from '@nestjs/common';
import { AppService } from './app.service';
import { TasksService } from './tasks/tasks.service';

@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    private readonly tasksService: TasksService,
  ) {}

  @Get('health')
  getHealth() {
    return {
      status: 'ok',
      feeds: {
        coinmarketcap: this.tasksService.currencyCoinmarketcap.length,
        binance: this.tasksService.binance.length,
        bitfinex: this.tasksService.bitfinex.length,
      },
    };
  }

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }
}
