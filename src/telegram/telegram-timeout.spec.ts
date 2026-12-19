import { Telegram } from 'telegraf';
import { installTelegramTimeout } from './telegram-timeout';
import { options } from './telegram-config.factory';
import { ConfigService } from '@nestjs/config';
import { BotPostsService } from './bot-posts.service';

describe('Telegram deadlines', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('aborts a stuck send and lets another chat run', async () => {
    jest.useFakeTimers();
    const client = new Telegram('test');
    const call = jest
      .fn()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValue({ message_id: 7 });
    client.callApi = call;
    installTelegramTimeout(client);
    installTelegramTimeout(client);
    const service = new BotPostsService();
    const ctx = { telegram: client, chat: { id: 5 } };
    const first = expect(service.text(ctx, 'first')).rejects.toThrow(
      'Telegram post send failed',
    );
    const next = service.text({ ...ctx, chat: { id: 6 } }, 'next');
    await jest.advanceTimersByTimeAsync(14_999);
    expect(call.mock.calls[0][2].signal.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await Promise.all([first, next]);
    expect(call.mock.calls[0][2].signal.aborted).toBe(true);
    expect(call).toHaveBeenCalledTimes(2);
    expect(service.stats().queuedTelegramOperations).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('applies the longer media deadline to per-update clients via middleware', async () => {
    jest.useFakeTimers();
    const client = new Telegram('test');
    const call = jest.fn(() => new Promise<never>(() => {}));
    client.callApi = call;
    const config = await options().useFactory(new ConfigService());
    const middleware = config.middlewares[0] as any;
    const next = jest.fn();
    await middleware({ telegram: client }, next);
    expect(next).toHaveBeenCalledTimes(1);
    const assertion = expect(client.sendPhoto(5, 'test')).rejects.toThrow(
      'timed out',
    );
    await jest.advanceTimersByTimeAsync(29_999);
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    await assertion;
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps Telegram errors intact and propagates caller cancellation', async () => {
    jest.useFakeTimers();
    const client = new Telegram('test');
    const controller = new AbortController();
    const error = { response: { error_code: 429 } };
    const call = jest.fn().mockRejectedValue(error);
    client.callApi = call;
    installTelegramTimeout(client);
    const task = client.callApi(
      'getMe',
      {},
      { signal: controller.signal as any },
    );
    controller.abort();
    await expect(task).rejects.toBe(error);
    expect(call.mock.calls[0][2].signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });
});
