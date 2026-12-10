import type { IndexKind } from './bot-posts.service';

export function indexKeyboard(paused: boolean, kind: IndexKind, text = '') {
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  if (kind === 'moex') {
    const table =
      /<pre>([\s\S]*?)<\/pre>/.exec(text)?.[1] ||
      [...text.matchAll(/<code>([^<]*)<\/code>/g)]
        .map((match) => match[1])
        .join('\n');
    const tickers = [
      ...new Set(
        table
          .split('\n')
          .map((line) => /^([A-Z0-9._-]{1,24})\s/.exec(line)?.[1])
          .filter(Boolean),
      ),
    ].slice(0, 10);
    for (let index = 0; index < tickers.length; index += 2) {
      rows.push(
        tickers.slice(index, index + 2).map((ticker) => ({
          text: ticker,
          callback_data: `quote:tbank:share:${ticker}:1h`,
        })),
      );
    }
  }
  rows.push([
    {
      text: paused ? '▶ Продолжить обновление' : '⏸ Пауза обновления',
      callback_data: paused ? 'index:resume' : 'index:pause',
    },
  ]);
  return { inline_keyboard: rows };
}
