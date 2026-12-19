import { Telegram } from 'telegraf';

const installed = new WeakSet<Telegram>();

// Telegraf creates a separate Telegram instance for each webhook update.
export function installTelegramTimeout(client: Telegram): void {
  if (installed.has(client)) return;
  const call = client.callApi.bind(client) as Telegram['callApi'];
  client.callApi = async (method, payload, options = {}) => {
    const timeout =
      method === 'sendPhoto' || method === 'editMessageMedia' ? 30_000 : 15_000;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const signal = options.signal;
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel);
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Telegram request timed out'));
        cancel();
      }, timeout);
    });
    try {
      return await Promise.race([
        call(method, payload, {
          ...options,
          // Telegraf types refer to the older abort-controller shim.
          signal: controller.signal as unknown as typeof signal,
        }),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  };
  installed.add(client);
}
