import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { getBotToken } from 'nestjs-telegraf';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { Telegraf } from 'telegraf';
import { BOT_COMMANDS } from './telegram/telegram.service';
import { AdminStatsService } from './telegram/admin-stats.service';
import { installTelegramTimeout } from './telegram/telegram-timeout';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const config = app.get(ConfigService);
  const bot = app.get<Telegraf>(getBotToken());
  installTelegramTimeout(bot.telegram);
  bot.catch((error) => {
    const code = (error as { response?: { error_code?: number } })?.response
      ?.error_code;
    Logger.warn(
      `Telegram update could not be completed (${
        code || 'request'
      }); keeping service running`,
      'Telegram',
    );
  });
  const domain = config.getOrThrow<string>('TELEGRAM_WEBHOOK_DOMAIN');
  const secretToken = config.get<string>('TELEGRAM_WEBHOOK_SECRET');
  if (config.get('NODE_ENV') === 'production' && !secretToken) {
    throw new Error('TELEGRAM_WEBHOOK_SECRET is required in production');
  }
  app.setGlobalPrefix('api');
  app.enableCors();
  app.enableShutdownHooks();
  await app.listen(
    Number(config.get('PORT') || 3030),
    config.get<string>('HOST') || '127.0.0.1',
  );
  await bot.launch({
    webhook: {
      domain,
      hookPath: '/bot',
      host: '127.0.0.1',
      port: Number(config.get('TELEGRAM_WEBHOOK_PORT') || 3031),
      secretToken,
      ipAddress: config.get('TELEGRAM_WEBHOOK_IP'),
      maxConnections: 10,
    },
  });
  try {
    await bot.telegram.setMyCommands(BOT_COMMANDS);
    await bot.telegram.setChatMenuButton({ menuButton: { type: 'commands' } });
    await app.get(AdminStatsService).registerMenu(BOT_COMMANDS);
  } catch {
    Logger.warn(
      'Telegram command menu could not be refreshed yet',
      'Bootstrap',
    );
  }
  Logger.log('Telegram webhook registered', 'Bootstrap');
}
bootstrap().catch(() => {
  // Telegram/network exceptions can contain the token in the request URL.
  Logger.error(
    'Startup failed; check configuration and API connectivity',
    'Bootstrap',
  );
  process.exit(1);
});
