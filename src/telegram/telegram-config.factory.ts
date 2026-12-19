import { ConfigService } from '@nestjs/config';
import {
  TelegrafModuleAsyncOptions,
  TelegrafModuleOptions,
} from 'nestjs-telegraf';
import { installTelegramTimeout } from './telegram-timeout';

const telegrafModuleOptions = (
  configService: ConfigService,
): TelegrafModuleOptions => {
  return {
    token: configService.get('TELEGRAM_API_TOKEN'),
    middlewares: [
      async (ctx, next) => {
        installTelegramTimeout(ctx.telegram);
        return next();
      },
    ],

    // main.ts awaits startup so a failed registration cannot leave a healthy-looking app.
    launchOptions: false,
  };
};

export const options = (): TelegrafModuleAsyncOptions => {
  return {
    inject: [ConfigService],
    useFactory: (configService: ConfigService) =>
      telegrafModuleOptions(configService),
  };
};
