import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { Action, Ctx, InjectBot, Update } from 'nestjs-telegraf';
import { Telegraf } from 'telegraf';
import { BybitMarketService } from '../market/bybit-market.service';
import { MoexMarketService } from '../market/moex-market.service';
import { TasksService } from '../tasks/tasks.service';
import { BotPostsService, IndexKind } from './bot-posts.service';
import { indexKeyboard } from './index-keyboard';
import { TBankMarketService } from '../market/tbank-market.service';
import { MarketInstrument } from '../charts/chart.types';

@Injectable()
@Update()
export class IndexWidgetService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IndexWidgetService.name);
  private interval?: ReturnType<typeof setInterval>;
  private refreshing = false;
  private stopped = false;
  private readonly snapshots = new Map<
    IndexKind,
    { text: string; expires: number }
  >();
  private readonly building = new Map<IndexKind, Promise<string>>();
  private readonly latestShows = new Map<string, number>();
  private showSequence = 0;
  private readonly russianInstruments = new Map<string, MarketInstrument>();

  constructor(
    private readonly tasks: TasksService,
    private readonly bybit: BybitMarketService,
    private readonly posts: BotPostsService,
    @InjectBot() private readonly bot: Telegraf,
    @Optional() private readonly moex?: MoexMarketService,
    @Optional() private readonly tbank?: TBankMarketService,
  ) {}

  onModuleInit(): void {
    this.stopped = false;
    this.interval = setInterval(() => {
      void this.refresh().catch(() => this.logger.warn('Index refresh failed'));
    }, 30_000);
    this.interval.unref?.();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.interval) clearInterval(this.interval);
  }

  async show(ctx: any, kind: IndexKind = 'crypto'): Promise<void> {
    const key = `${ctx.chat.id}:${this.threadId(ctx) ?? ''}`;
    const token = ++this.showSequence;
    if (this.latestShows.size >= 1000 && !this.latestShows.has(key))
      this.latestShows.delete(this.latestShows.keys().next().value);
    this.latestShows.set(key, token);
    const isCurrent = () => this.latestShows.get(key) === token;
    try {
      let text: string;
      try {
        text = await this.buildText(kind);
      } catch (error) {
        if (isCurrent()) throw error;
        await this.posts.removeCommand(ctx);
        return;
      }
      if (!isCurrent()) {
        await this.posts.removeCommand(ctx);
        return;
      }
      await this.posts.text(ctx, text, {
        ...this.options(false, kind, text),
        __indexKind: kind,
        __isCurrent: isCurrent,
      });
      if (isCurrent())
        await this.posts.setIndexPaused(ctx.chat.id, false, this.threadId(ctx));
      await this.posts.removeCommand(ctx);
    } catch (error) {
      if (isCurrent()) throw error;
      await this.posts.removeCommand(ctx);
    } finally {
      if (isCurrent()) this.latestShows.delete(key);
    }
  }

  @Action(/^index:(pause|resume)$/)
  async toggle(@Ctx() ctx: any): Promise<void> {
    await ctx.answerCbQuery().catch(() => undefined);
    const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat?.id;
    const threadId = this.threadId(ctx);
    const message = ctx.callbackQuery?.message;
    const state = this.posts.current(chatId, threadId).index;
    if (!state || state.messageId !== message?.message_id) return;
    const data = ctx.callbackQuery?.data;
    if (data !== 'index:pause' && data !== 'index:resume') return;
    const paused = data === 'index:pause';
    await this.posts.setIndexPaused(chatId, paused, threadId);
    const text = state.lastText || (await this.buildText(state.kind));
    await this.posts.text(ctx, text, {
      ...this.options(paused, state.kind, text),
      __reuseExisting: true,
      __indexKind: state.kind,
    });
  }

  private async refresh(): Promise<void> {
    if (this.refreshing || this.stopped) return;
    this.refreshing = true;
    try {
      const active = this.posts.activeIndexes();
      if (!active.length) return;
      const texts = new Map<IndexKind, Promise<string>>();
      for (const row of active) {
        if (this.stopped) break;
        const current = this.posts.current(row.chatId, row.threadId).index;
        if (
          !current ||
          current.paused ||
          current.messageId !== row.messageId ||
          current.kind !== row.kind
        )
          continue;
        try {
          const kind = row.kind || 'crypto';
          if (!texts.has(kind)) texts.set(kind, this.buildText(kind));
          const text = await texts.get(kind);
          if (this.priceContent(current.lastText) === this.priceContent(text))
            continue;
          await this.posts.text(
            {
              chat: { id: row.chatId },
              threadId: row.threadId,
              telegram: this.bot.telegram,
            },
            text,
            {
              ...this.options(false, kind, text),
              __reuseExisting: true,
              __activeIndexOnly: true,
              __indexKind: kind,
            },
          );
        } catch (error) {
          if (error?.telegramCode === 403)
            await this.posts.setIndexPaused(row.chatId, true, row.threadId);
          this.logger.warn('Index post could not be refreshed');
        }
      }
    } finally {
      this.refreshing = false;
    }
  }

  private async buildText(kind: IndexKind = 'crypto'): Promise<string> {
    const snapshot = this.snapshots.get(kind);
    if (snapshot && snapshot.expires > Date.now()) return snapshot.text;
    if (this.building.has(kind)) return this.building.get(kind);
    const pending = kind === 'crypto' ? this.fetchText() : this.fetchMoexText();
    this.building.set(kind, pending);
    try {
      const text = await pending;
      this.snapshots.set(kind, { text, expires: Date.now() + 10_000 });
      return text;
    } finally {
      if (this.building.get(kind) === pending) this.building.delete(kind);
    }
  }

  private priceContent(text?: string): string {
    return (text || '')
      .split('\n')
      .filter((line) => !line.startsWith('MOEX ·'))
      .join('\n');
  }

  private async fetchMoexText(): Promise<string> {
    if (!this.moex) return 'Данные MOEX пока недоступны.';
    const shares = [...(await this.moex.getTop10())]
      .sort((a, b) => b.capitalization - a.capitalization)
      .slice(0, 10);
    if (!this.tbank?.enabled) throw new Error('TBank quotes are unavailable');
    const tickers = new Set(shares.map((share) => share.ticker));
    for (const ticker of this.russianInstruments.keys())
      if (!tickers.has(ticker)) this.russianInstruments.delete(ticker);
    for (const share of shares) {
      if (this.russianInstruments.has(share.ticker)) continue;
      try {
        const instrument = await this.tbank.resolve(share.ticker);
        if (instrument?.market === 'share')
          this.russianInstruments.set(share.ticker, instrument);
      } catch {
        // Keep the capitalization ranking even when one ticker is unavailable.
      }
    }
    const quotes = await this.tbank.quoteMany([
      ...this.russianInstruments.values(),
    ]);
    if (!quotes.size) throw new Error('TBank quotes are unavailable');
    const values = shares.map((share) => {
      const ticker = share.ticker.replace(/[^A-Z0-9._-]/gi, '').slice(0, 12);
      const instrument = this.russianInstruments.get(share.ticker);
      const quote = instrument && quotes.get(instrument.uid);
      const price = quote ? this.formatPrice(quote.price) : '—';
      const change =
        quote?.previousClose > 0
          ? (quote.price / quote.previousClose - 1) * 100
          : null;
      return [ticker, price, this.formatPercent(change)];
    });
    return this.quoteTable(['Акция', 'Цена ₽', 'День%'], values);
  }

  private formatPercent(value: number | null): string {
    return value !== null && Number.isFinite(value)
      ? `${value > 0 ? '+' : ''}${value.toFixed(2)}%`
      : '—';
  }

  private escapeHtml(value: string): string {
    return String(value || '').replace(
      /[&<>]/g,
      (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]),
    );
  }

  private headerAdvance(label: string): number {
    // Relative advances of Desktop's bold labels in monospace-cell units.
    // Counting characters alone shifts Cyrillic headings by almost two cells.
    return (
      {
        Coin: 3.864,
        Price: 4.222,
        '24h%': 4.765,
        Акция: 5.655,
        'Цена ₽': 6.155,
        'День%': 6.1,
      }[label] ?? label.length
    );
  }

  private boldHeader(labels: string[], starts: number[]): string {
    const hairAdvance = 0.22735;
    let cursor = 0;
    return labels
      .map((label, index) => {
        const gap = Math.max(0, starts[index] - cursor);
        let cells = Math.floor(gap);
        let hairs = Math.round((gap - cells) / hairAdvance);
        if (
          Math.abs(cells + 1 - gap) <
          Math.abs(cells + hairs * hairAdvance - gap)
        ) {
          cells++;
          hairs = 0;
        }
        const spacing =
          (cells ? `<code>${'\u00a0'.repeat(cells)}</code>` : '') +
          '\u200a'.repeat(hairs);
        cursor += cells + hairs * hairAdvance + this.headerAdvance(label);
        return spacing + `<b>${this.escapeHtml(label)}</b>`;
      })
      .join('');
  }

  private quoteTable(labels: string[], rows: string[][]): string {
    if (!rows.length) return 'Данные пока недоступны.';
    const tickerWidth = Math.max(6, ...rows.map((row) => row[0].length + 1));
    const occupiedPrice = Math.max(
      labels[1].length,
      ...rows.map((row) => row[1].length),
    );
    const occupiedChange = Math.max(
      labels[2].length,
      ...rows.map((row) => row[2].length),
    );
    const priceWidth = Math.max(12, occupiedPrice);
    const changeWidth = Math.max(7, occupiedChange);
    const header = this.boldHeader(labels, [
      0,
      tickerWidth +
        priceWidth -
        occupiedPrice / 2 -
        this.headerAdvance(labels[1]) / 2,
      tickerWidth +
        priceWidth +
        2 +
        changeWidth -
        occupiedChange / 2 -
        this.headerAdvance(labels[2]) / 2,
    ]);
    return [
      header,
      ...rows.map(
        (row) =>
          `<code>${this.escapeHtml(
            row[0].padEnd(tickerWidth) +
              row[1].padStart(priceWidth) +
              '  ' +
              row[2].padStart(changeWidth),
          )}</code>`,
      ),
    ].join('\n');
  }

  private async fetchText(): Promise<string> {
    const coins = this.tasks.currencyCoinmarketcap.slice(0, 10);
    const rows: string[][] = [];
    for (const coin of coins) {
      const symbol = String(coin.symbol)
        .replace(/[^a-zA-Z0-9._-]/g, '')
        .slice(0, 24);
      let rawPrice = Number(coin.quote?.USD?.price);
      let rawChange = Number(coin.quote?.USD?.percent_change_24h);
      if (symbol.toUpperCase() !== 'USDT') {
        try {
          const instrument = await this.bybit.resolve(`${symbol}USDT`);
          if (instrument?.market === 'spot' && instrument.currency === 'USDT') {
            const quote = await this.bybit.quote(instrument);
            if (Number.isFinite(quote?.price) && quote.price > 0) {
              rawPrice = quote.price;
              const percentage = quote.changePercent24h;
              if (Number.isFinite(percentage)) rawChange = percentage;
            }
          }
        } catch {
          // A missing quote must not remove an asset from the CMC top ten.
        }
      }
      const price =
        Number.isFinite(rawPrice) && rawPrice > 0
          ? this.formatPrice(rawPrice)
          : '—';
      const change = Number.isFinite(rawChange)
        ? `${rawChange > 0 ? '+' : ''}${rawChange.toFixed(2)}%`
        : '—';
      rows.push([symbol, `$${price}`, change]);
    }
    return this.quoteTable(['Coin', 'Price', '24h%'], rows);
  }

  private formatPrice(price: number): string {
    return price >= 100
      ? price.toFixed(2)
      : price.toFixed(8).replace(/0+$/, '').replace(/\.$/, '.00');
  }

  private options(paused: boolean, kind: IndexKind = 'crypto', text = ''): any {
    return {
      parse_mode: 'HTML',
      reply_markup: indexKeyboard(paused, kind, text),
    };
  }

  private threadId(ctx: any): number | undefined {
    return (
      ctx.message?.message_thread_id ??
      ctx.channelPost?.message_thread_id ??
      ctx.callbackQuery?.message?.message_thread_id ??
      ctx.threadId
    );
  }
}
