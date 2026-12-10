import { HttpService } from '@nestjs/axios';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { firstValueFrom } from 'rxjs';

export interface RankedCoin {
  id: number;
  name: string;
  symbol: string;
  quote: { USD: { price: number; percent_change_24h: number | string } };
}

@Injectable()
export class TasksService implements OnModuleInit {
  private readonly logger = new Logger(TasksService.name);
  private coins: RankedCoin[] = [];

  constructor(
    private readonly config: ConfigService,
    private readonly http: HttpService,
  ) {}

  get currencyCoinmarketcap(): RankedCoin[] {
    return this.coins;
  }

  async onModuleInit() {
    try {
      await this.getTop10Currency();
    } catch {
      /* Retry at the next scheduled refresh. */
    }
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async getTop10Currency() {
    try {
      const response = await firstValueFrom(
        this.http.get<{ data: RankedCoin[] }>(
          'https://pro-api.coinmarketcap.com/v1/cryptocurrency/listings/latest?start=1&limit=10&convert=USD&sort=market_cap&sort_dir=desc',
          {
            headers: {
              'X-CMC_PRO_API_KEY': this.config.get('COINMARKETCAP_API'),
              Accept: 'application/json',
            },
          },
        ),
      );
      if (
        !Array.isArray(response.data?.data) ||
        !response.data.data.length ||
        response.data.data.some((coin) => !coin.symbol)
      )
        throw new Error('Invalid ranking');
      this.coins = response.data.data.slice(0, 10);
      return response;
    } catch {
      this.logger.warn(
        'CoinMarketCap ranking unavailable; keeping last successful data',
      );
      throw new Error('CoinMarketCap ranking unavailable');
    }
  }
}
