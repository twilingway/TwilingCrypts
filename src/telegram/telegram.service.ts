import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Ctx, Message, On, Start, Update } from 'nestjs-telegraf';
import { Context } from 'telegraf';
import { User } from 'node-telegram-bot-api';
import { TasksService } from '../tasks/tasks.service';
import { ChartTelegramService } from './chart-telegram.service';
import { IndexWidgetService } from './index-widget.service';
import { BotPostsService } from './bot-posts.service';
import { validInstrumentQuery } from '../market/instrument-search';

export const BOT_COMMANDS = [
  { command: 'start', description: 'Открыть бота' },
  { command: 'help', description: 'Котировки и графики' },
  { command: 'index', description: 'Топ-10: живые котировки Bybit' },
  { command: 'moex', description: 'Топ-10 акций РФ' },
  { command: 'imoex', description: 'Индекс Мосбиржи' },
  { command: 'chart', description: 'График по тикеру' },
  { command: 'search', description: 'Найти инструмент по названию' },
  { command: 'btc', description: 'Bitcoin · Bybit' },
  { command: 'eth', description: 'Ethereum · Bybit' },
  { command: 'sber', description: 'Сбербанк' },
  { command: 'gazp', description: 'Газпром' },
];

@Update()
export class TelegramService {
  private readonly logger = new Logger(TelegramService.name);
  private readonly users = new Set<number>();
  private requests = 0;

  constructor(
    private readonly config: ConfigService,
    private readonly tasks: TasksService,
    private readonly charts: ChartTelegramService,
    private readonly indexes: IndexWidgetService,
    private readonly posts: BotPostsService,
  ) {}

  async updateStatus(user?: User) {
    if (user) {
      if (this.users.size >= 10000)
        this.users.delete(this.users.values().next().value);
      this.users.add(user.id);
    }
    this.requests++;
  }

  @Start()
  async startCommand(@Ctx() ctx: Context) {
    const incoming = ctx.message ?? ctx.channelPost;
    await this.updateStatus(ctx.from);
    const message = await ctx.reply(
      'TwilingCrypts\n\n!BTC — Bybit spot\n!BTCUSDT.P — бессрочный контракт\n!SBER — Московская биржа\n\n/index — топ-10 криптовалют\n/moex — топ-10 акций РФ\n/imoex — индекс Мосбиржи\n/chart — выбрать инструмент\n/search ВТБ — поиск по названию',
    );
    await this.posts.markBotPost(
      ctx.chat.id,
      message.message_id,
      incoming && 'message_thread_id' in incoming
        ? incoming.message_thread_id
        : undefined,
    );
  }

  @On('channel_post')
  async channelPost(@Ctx() ctx: Context) {
    const incoming = ctx.channelPost;
    if (!incoming || !('text' in incoming)) return;
    if (/^\/start(?:@twilingcrypts_bot)?$/i.test(incoming.text.trim()))
      await this.startCommand(ctx);
    else await this.getMessage(incoming.text, ctx);
  }

  @On('text')
  async getMessage(@Message('text') text: string, @Ctx() ctx: Context) {
    const incoming = ctx.message ?? ctx.channelPost;
    const command = text
      .trim()
      .toLowerCase()
      .replace(/@twilingcrypts_bot(?=\s|$)/, '');
    const shortcut = /^\/(btc|eth|sber|gazp)$/.exec(command);
    if (shortcut) {
      await this.charts.show(ctx, `!${shortcut[1].toUpperCase()}`);
      return;
    }
    const search = /^\/search(?:\s+(.+))?$/i.exec(command);
    if (search?.[1]) {
      await this.charts.search(ctx, search[1]);
      return;
    }
    if (search) {
      await ctx.reply(
        'Введите название или тикер, например ВТБ, Газпром или BTC.',
        {
          reply_markup: {
            force_reply: true,
            selective: true,
            input_field_placeholder: 'ВТБ, Газпром или BTC',
          },
        },
      );
      return;
    }
    const explicit = /^\/chart\s+(.+)$/i.exec(command);
    if (explicit) {
      await this.charts.show(ctx, `!${explicit[1].replace(/^!/, '')}`);
      return;
    }
    if (command === '/chart') {
      await ctx.reply(
        'Введите тикер или название, например BTC, SBER или ВТБ.',
        {
          reply_markup: {
            force_reply: true,
            selective: true,
            input_field_placeholder: 'BTC, SBER или ВТБ',
          },
        },
      );
      return;
    }
    if (
      incoming &&
      'reply_to_message' in incoming &&
      incoming.reply_to_message?.from?.id === ctx.botInfo?.id &&
      'text' in incoming.reply_to_message &&
      /^(Введите тикер|Введите название или тикер)/.test(
        incoming.reply_to_message.text,
      ) &&
      validInstrumentQuery(text)
    ) {
      if (incoming.reply_to_message.text.startsWith('Введите название'))
        await this.charts.search(ctx, text.trim());
      else await this.charts.show(ctx, `!${text.trim()}`);
      return;
    }
    if (command.startsWith('!')) {
      await this.updateStatus(ctx.from);
      await this.charts.show(ctx, text);
      return;
    }
    if (command === '/index' || command === '/moex' || command === '/imoex') {
      try {
        await this.indexes.show(
          ctx,
          command === '/moex'
            ? 'moex'
            : command === '/imoex'
            ? 'imoex'
            : 'crypto',
        );
        await this.updateStatus(ctx.from);
      } catch {
        this.logger.warn('Index request failed');
        await ctx.reply(
          'Котировки временно недоступны. Попробуйте чуть позже.',
        );
      }
      return;
    }
    if (command === '/help') {
      const message = await ctx.reply(
        '!BTC — криптовалюта\n!BTCUSDT.P — бессрочный контракт\n!SBER, !GAZP, !ВТБ — российские акции\n/search ВТБ — поиск по названию или тикеру\n\nМожно указать период: !SBER 15m.\nТаймфреймы переключаются кнопками под графиком.\n\n/index — топ-10 криптовалют\n/moex — топ-10 акций РФ\n/imoex — индекс Мосбиржи',
      );
      await this.posts.markBotPost(
        ctx.chat.id,
        message.message_id,
        incoming && 'message_thread_id' in incoming
          ? incoming.message_thread_id
          : undefined,
      );
    }
    if (command === '/statusinfo')
      await ctx.reply(`Users: ${this.users.size}\nRequests: ${this.requests}`);
    if (command === '/clearstatus') {
      this.users.clear();
      this.requests = 0;
      await ctx.reply('Статус очищен');
    }
  }
}
