import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import {
  UsageChatMetadata,
  UsageStatsService,
  USAGE_PERIODS,
} from './usage-stats.service';

const NOW = Date.UTC(2026, 11, 10, 12);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;
const FILE = '/run/twilingcrypts-bot/usage.json';
const privateChat = (id = 10): UsageChatMetadata => ({
  id,
  type: 'private',
  title: `User ${id}`,
});

function service(file?: string): UsageStatsService {
  return new UsageStatsService(new ConfigService({ USAGE_STATS_FILE: file }));
}

// Persistence tests use only mocked RAM files, including on Windows.
function ramFile(initial?: string) {
  const files = new Map<string, string>();
  if (initial !== undefined) files.set(FILE, initial);
  const descriptors = new Map<number, string>();
  let nextFd = 100;
  const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
  const statfs = jest
    .spyOn(fs, 'statfsSync')
    .mockReturnValue({ type: 0x01021994 } as any);
  const lstat = jest.spyOn(fs, 'lstatSync').mockImplementation(((
    path: string,
  ) => {
    if (!files.has(path)) throw missing();
    return { isSymbolicLink: () => false };
  }) as any);
  const open = jest.spyOn(fs, 'openSync').mockImplementation(((
    path: string,
    flags: number,
  ) => {
    if (flags & fs.constants.O_CREAT) {
      if (files.has(path)) throw new Error('exclusive create failed');
      files.set(path, '');
    } else if (!files.has(path)) {
      throw missing();
    }
    const descriptor = ++nextFd;
    descriptors.set(descriptor, path);
    return descriptor;
  }) as any);
  const fstat = jest.spyOn(fs, 'fstatSync').mockImplementation(((
    fd: number,
  ) => ({
    isFile: () => true,
    size: Buffer.byteLength(files.get(descriptors.get(fd)) ?? ''),
  })) as any);
  const read = jest
    .spyOn(fs, 'readFileSync')
    .mockImplementation(((fd: number) =>
      files.get(descriptors.get(fd))) as any);
  const chmod = jest.spyOn(fs, 'fchmodSync').mockImplementation(() => {});
  const write = jest.spyOn(fs, 'writeFileSync').mockImplementation(((
    fd: number,
    data: string,
  ) => {
    files.set(descriptors.get(fd), data);
  }) as any);
  jest.spyOn(fs, 'fsyncSync').mockImplementation(() => {});
  jest.spyOn(fs, 'closeSync').mockImplementation((fd) => {
    descriptors.delete(fd);
  });
  const rename = jest.spyOn(fs, 'renameSync').mockImplementation(((
    from: string,
    to: string,
  ) => {
    files.set(to, files.get(from));
    files.delete(from);
  }) as any);
  const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(((
    path: string,
  ) => {
    files.delete(path);
  }) as any);
  return {
    files,
    statfs,
    lstat,
    open,
    fstat,
    read,
    chmod,
    write,
    rename,
    unlink,
  };
}

describe('UsageStatsService rolling RAM statistics', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('uses exact inclusive rolling boundaries for all four periods', () => {
    for (const period of USAGE_PERIODS) {
      const stats = service();
      const cutoff = NOW - period.milliseconds;
      stats.observe({
        at: cutoff,
        user: { id: 1, name: 'Boundary' },
        chat: privateChat(1),
      });
      stats.observe({
        at: cutoff - 1,
        user: { id: 2, name: 'Outside' },
        chat: privateChat(2),
      });
      stats.observe({
        at: NOW,
        user: { id: 3, name: 'Now' },
        chat: privateChat(3),
      });
      expect(stats.summary(period.key)).toEqual({
        users: 2,
        chats: 2,
        privateChats: 2,
        groups: 0,
        channels: 0,
      });
      expect(stats.listUsers(period.key).map((row) => row.id)).toEqual([3, 1]);
      expect(stats.summary(period.key, NOW + 1).users).toBe(1);
      expect(stats.summary(period.key, NOW + 1).chats).toBe(1);
    }
  });

  it('counts unique people independently of chats and ignores older metadata', () => {
    const stats = service();
    stats.observe({
      at: NOW - 100,
      user: { id: 1, name: 'Old', username: 'oldname' },
      chat: privateChat(10),
    });
    stats.observe({
      user: { id: 1, name: 'Current' },
      chat: { id: -20, type: 'group', title: 'Current group' },
    });
    stats.observe({
      at: NOW - 50,
      user: { id: 1, name: 'Delayed' },
      chat: { id: -20, type: 'group', title: 'Delayed group' },
    });
    stats.observe({ user: { id: 2, name: 'Second' }, chat: privateChat(10) });
    expect(stats.summary('hour')).toEqual({
      users: 2,
      chats: 2,
      privateChats: 1,
      groups: 1,
      channels: 0,
    });
    expect(stats.listUsers('hour')[0]).toEqual({
      id: 1,
      name: 'Current',
      lastSeen: NOW,
      lastChatId: -20,
    });
    expect(stats.getChat(-20)?.title).toBe('Current group');
    const copy = stats.listUsers('hour')[0];
    copy.name = 'Mutation';
    const chat = stats.getChat(-20);
    chat.title = 'Mutation';
    expect(stats.listUsers('hour')[0].name).toBe('Current');
    expect(stats.getChat(-20)?.title).toBe('Current group');
  });

  it('groups both Telegram group types and never estimates readers of a channel', () => {
    const stats = service();
    stats.observe({ user: { id: 1, name: 'Person' }, chat: privateChat() });
    stats.observe({ chat: { id: -1, type: 'group', title: 'Group' } });
    stats.observe({
      chat: { id: -2, type: 'supergroup', title: 'Supergroup' },
    });
    stats.observe({ chat: { id: -3, type: 'channel', title: 'Channel' } });
    expect(stats.summary('day')).toEqual({
      users: 1,
      chats: 4,
      privateChats: 1,
      groups: 2,
      channels: 1,
    });
  });

  it('does not count metadata as activity and only touches subscriptions of known chats', () => {
    const stats = service();
    stats.rememberChat({ id: -20, type: 'channel', title: 'Known' });
    expect(stats.getChat(-20)).toEqual({
      id: -20,
      type: 'channel',
      title: 'Known',
    });
    expect(stats.summary('month').chats).toBe(0);
    stats.touchSubscriptions([-20, -999, -20]);
    expect(stats.summary('hour')).toEqual({
      users: 0,
      chats: 1,
      privateChats: 0,
      groups: 0,
      channels: 1,
    });
    expect(stats.getChat(-999)).toBeUndefined();
    expect(stats.listChats('hour')).toEqual([
      {
        id: -20,
        type: 'channel',
        title: 'Known',
        lastSeen: 0,
        lastSubscriptionAt: NOW,
      },
    ]);
  });

  it('sorts chats by requests or subscriptions without refreshing the human activity', () => {
    const stats = service();
    stats.observe({
      at: NOW - 2 * HOUR,
      user: { id: 1, name: 'Person' },
      chat: privateChat(10),
    });
    stats.observe({
      at: NOW - 100,
      chat: { id: -20, type: 'group', title: 'Group' },
    });
    stats.touchSubscriptions([10]);
    stats.touchSubscriptions([10], NOW - 500);
    expect(stats.summary('hour').users).toBe(0);
    expect(stats.listChats('hour').map((chat) => chat.id)).toEqual([10, -20]);
    expect(stats.listChats('hour')[0]).toMatchObject({
      lastSeen: NOW - 2 * HOUR,
      lastSubscriptionAt: NOW,
    });
    jest.setSystemTime(NOW + HOUR + 1);
    expect(stats.summary('hour').chats).toBe(0);
    expect(stats.summary('day').chats).toBe(2);
  });

  it('ignores expired events, future dates, non-integer times and invalid identities', () => {
    const stats = service();
    for (const at of [NOW - MONTH - 1, NOW + 1, NaN, Infinity, NOW - 0.5, 0]) {
      stats.observe({
        at,
        updateId: 7,
        user: { id: 1, name: 'Ignored' },
        chat: privateChat(),
      });
      stats.touchSubscriptions([10], at);
    }
    stats.observe({ chat: { ...privateChat(), id: NaN } });
    stats.rememberChat({ ...privateChat(), type: 'wrong' } as any);
    expect(stats.summary('month').chats).toBe(0);
    stats.observe({
      updateId: 7,
      user: { id: -1, name: 'Invalid user' },
      chat: privateChat(),
    });
    expect(stats.summary('month')).toMatchObject({ users: 0, chats: 1 });
    expect(stats.summary('month', NOW - 1).chats).toBe(0);
  });

  it('deduplicates repeated updates without moving their activity to the retry time', () => {
    const stats = service();
    stats.observe({
      at: NOW - HOUR,
      updateId: 0,
      user: { id: 1, name: 'Original' },
      chat: privateChat(),
    });
    jest.setSystemTime(NOW + 1);
    stats.observe({
      updateId: 0,
      user: { id: 1, name: 'Retry' },
      chat: privateChat(20),
    });
    expect(stats.summary('hour').users).toBe(0);
    expect(stats.getChat(20)).toBeUndefined();
    expect(stats.listUsers('day')[0]).toMatchObject({
      name: 'Original',
      lastSeen: NOW - HOUR,
    });
  });

  it('normalizes and limits only whitelisted metadata and removes obsolete usernames', () => {
    const stats = service();
    stats.observe({
      user: { id: 1, name: '  Test\n\u202eName  ', username: '@first_user' },
      chat: {
        ...privateChat(),
        title: '  Chat\t title  ',
        username: '@chat_name',
      },
    });
    expect(stats.listUsers('hour')[0]).toMatchObject({
      name: 'Test Name',
      username: 'first_user',
    });
    expect(stats.getChat(10)).toMatchObject({
      title: 'Chat title',
      username: 'chat_name',
    });
    stats.observe({
      user: { id: 1, name: '🎹'.repeat(200), username: 'bad/path' },
      chat: { ...privateChat(), title: 'я'.repeat(500) },
    });
    expect(Array.from(stats.listUsers('hour')[0].name)).toHaveLength(96);
    expect(Array.from(stats.getChat(10).title)).toHaveLength(128);
    expect(stats.listUsers('hour')[0].username).toBeUndefined();
    expect(stats.getChat(10).username).toBeUndefined();
  });

  it('prunes strictly older than 30 days while subscriptions retain chats independently', () => {
    const stats = service();
    stats.observe({
      at: NOW - MONTH,
      user: { id: 1, name: 'Boundary' },
      chat: privateChat(10),
    });
    stats.observe({
      at: NOW - MONTH,
      user: { id: 2, name: 'Subscribed' },
      chat: privateChat(20),
    });
    stats.touchSubscriptions([20]);
    stats.rememberChat(privateChat(30));
    stats.prune();
    expect(stats.summary('month').users).toBe(2);
    const start = stats.startedAt;
    stats.prune(NOW + 1);
    expect(stats.summary('month', NOW + 1)).toMatchObject({
      users: 0,
      chats: 1,
    });
    expect(stats.getChat(10)).toBeUndefined();
    expect(stats.getChat(20)).toBeDefined();
    expect(stats.getChat(30)).toBeDefined();
    stats.prune(NOW + MONTH + 1);
    expect(stats.getChat(20)).toBeUndefined();
    expect(stats.getChat(30)).toBeUndefined();
    expect(stats.startedAt).toBe(start);
  });

  it('bounds users to 10000 and chats to 1000 by evicting the oldest rows', () => {
    const stats = service();
    for (let id = 1; id <= 10001; id++) {
      stats.observe({
        at: NOW - 20000 + id,
        user: { id, name: `User ${id}` },
        chat: privateChat(),
      });
    }
    expect(stats.summary('month').users).toBe(10000);
    expect(stats.listUsers('month').some((user) => user.id === 1)).toBe(false);
    expect(stats.listUsers('month')[0].id).toBe(10001);
    for (let id = 1; id <= 1001; id++) {
      stats.observe({
        at: NOW - 2000 + id,
        chat: { id: -id, type: 'channel', title: `Channel ${id}` },
      });
    }
    expect(stats.summary('month').chats).toBe(1000);
    expect(stats.getChat(10)).toBeUndefined();
    expect(stats.getChat(-1)).toBeUndefined();
    expect(stats.getChat(-1001)).toBeDefined();
  });

  it('uses no filesystem in process-memory mode and does not restore another instance', () => {
    const statfs = jest.spyOn(fs, 'statfsSync');
    const open = jest.spyOn(fs, 'openSync');
    const stats = service();
    stats.observe({ user: { id: 1, name: 'Person' }, chat: privateChat() });
    stats.prune();
    expect(service().summary('month').users).toBe(0);
    expect(statfs).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('rejects every configured path except the dedicated file on actual tmpfs', () => {
    const statfs = jest
      .spyOn(fs, 'statfsSync')
      .mockReturnValue({ type: 0xef53 } as any);
    for (const path of [
      '/tmp/usage.json',
      'usage.json',
      `${FILE} `,
      '/run/twilingcrypts-bot/../usage.json',
    ])
      expect(() => service(path)).toThrow('tmpfs');
    expect(statfs).not.toHaveBeenCalled();
    expect(() => service(FILE)).toThrow('tmpfs');
    expect(statfs).toHaveBeenCalledWith('/run/twilingcrypts-bot');
  });

  it('atomically writes mode 0600 and restores the original start and update deduplication', () => {
    const ram = ramFile();
    const stats = service(FILE);
    expect(ram.rename).toHaveBeenCalledTimes(1);
    stats.observe({
      updateId: 77,
      user: { id: 1, name: 'Person' },
      chat: privateChat(),
    });
    stats.rememberChat({ id: -1, type: 'channel', title: 'Subscription' });
    stats.touchSubscriptions([-1]);
    expect(ram.chmod.mock.calls.every(([, mode]) => mode === 0o600)).toBe(true);
    const writeCall = ram.open.mock.calls.find(
      ([, flags]) => (Number(flags) & fs.constants.O_CREAT) !== 0,
    );
    expect(writeCall[0]).toMatch(
      /^\/run\/twilingcrypts-bot\/usage.json\.\d+\.[a-f0-9]+\.tmp$/,
    );
    expect(writeCall[2]).toBe(0o600);
    expect(Number(writeCall[1]) & fs.constants.O_EXCL).not.toBe(0);
    expect(ram.files.size).toBe(1);
    jest.setSystemTime(NOW + 5000);
    const restored = service(FILE);
    expect(restored.startedAt).toBe(stats.startedAt);
    expect(restored.summary('day')).toEqual(stats.summary('day'));
    expect(restored.listChats('day')).toEqual(stats.listChats('day'));
    restored.observe({
      updateId: 77,
      user: { id: 2, name: 'Retry' },
      chat: privateChat(20),
    });
    expect(restored.summary('day').users).toBe(1);
    expect(restored.getChat(20)).toBeUndefined();
  });

  it('checkpoints at most once per operation, skips unchanged state and rechecks tmpfs', () => {
    const ram = ramFile();
    const stats = service(FILE);
    ram.rename.mockClear();
    stats.observe({
      updateId: 1,
      user: { id: 1, name: 'Person' },
      chat: privateChat(),
    });
    expect(ram.rename).toHaveBeenCalledTimes(1);
    stats.observe({ updateId: 1, chat: privateChat() });
    stats.touchSubscriptions([999]);
    stats.prune();
    expect(ram.rename).toHaveBeenCalledTimes(1);
    stats.touchSubscriptions([10, 10]);
    expect(ram.rename).toHaveBeenCalledTimes(2);
    stats.touchSubscriptions([10]);
    expect(ram.rename).toHaveBeenCalledTimes(2);
    ram.statfs.mockReturnValue({ type: 0xef53 } as any);
    jest.setSystemTime(NOW + 1);
    expect(() => stats.touchSubscriptions([10])).toThrow('tmpfs');
    expect(ram.rename).toHaveBeenCalledTimes(2);
  });

  it('stores no message texts, command arguments, configuration secrets or unknown fields', () => {
    const ram = ramFile();
    const stats = new UsageStatsService(
      new ConfigService({
        USAGE_STATS_FILE: FILE,
        TELEGRAM_TOKEN: 'TOKEN_SECRET',
      }),
    );
    stats.observe({
      user: { id: 1, name: 'Person', token: 'USER_SECRET' },
      chat: { ...privateChat(), text: 'CHAT_SECRET' },
      text: 'MESSAGE_SECRET',
      command: '/secret ARGUMENT_SECRET',
    } as any);
    const serialized = ram.files.get(FILE);
    expect(serialized).not.toMatch(/SECRET|token|command|text/i);
    expect(serialized).not.toContain('\n');
    expect(Buffer.byteLength(serialized)).toBeLessThan(8 * 1024 * 1024);
    const snapshot = JSON.parse(serialized);
    expect(Object.keys(snapshot).sort()).toEqual([
      'chats',
      'startedAt',
      'updates',
      'users',
      'version',
    ]);
    expect(snapshot.version).toBe(1);
  });

  it('restores names truncated at whitespace and keeps update deduplication bounded', () => {
    const ram = ramFile();
    const stats = service(FILE);
    stats.observe({
      user: { id: 1, name: `${'a'.repeat(95)} rest` },
      chat: { ...privateChat(), title: `${'b'.repeat(127)} rest` },
    });
    expect(() => service(FILE)).not.toThrow();
    // Fill the bounded dedup structure in memory, then inspect one RAM checkpoint.
    const memory = service();
    for (let updateId = 0; updateId <= 4096; updateId++)
      memory.observe({ updateId, chat: privateChat() });
    expect((memory as any).updates.size).toBe(4096);
    expect((memory as any).updates.has(0)).toBe(false);
    expect((memory as any).updates.has(4096)).toBe(true);
    expect(ram.files.size).toBe(1);
  });

  it('prunes expired rows and records a new request with one checkpoint', () => {
    const ram = ramFile();
    const stats = service(FILE);
    stats.observe({ user: { id: 1, name: 'Old' }, chat: privateChat(1) });
    jest.setSystemTime(NOW + MONTH + 1);
    ram.rename.mockClear();
    stats.observe({ user: { id: 2, name: 'New' }, chat: privateChat(2) });
    expect(ram.rename).toHaveBeenCalledTimes(1);
    const snapshot = JSON.parse(ram.files.get(FILE));
    expect(snapshot.users.map((row) => row.id)).toEqual([2]);
    expect(snapshot.chats.map((row) => row.id)).toEqual([2]);
    expect(service(FILE).startedAt).toBe(NOW);
  });

  it('fails closed on corrupted, unknown-version, invalid, duplicate or future state', () => {
    const ram = ramFile();
    const stats = service(FILE);
    stats.observe({ user: { id: 1, name: 'Person' }, chat: privateChat() });
    const snapshot = JSON.parse(ram.files.get(FILE));
    const invalid = [
      '{broken',
      JSON.stringify({ ...snapshot, version: 2 }),
      JSON.stringify({ ...snapshot, startedAt: NOW + 1 }),
      JSON.stringify({ ...snapshot, token: 'unexpected' }),
      JSON.stringify({
        ...snapshot,
        users: [...snapshot.users, ...snapshot.users],
      }),
      JSON.stringify({
        ...snapshot,
        users: [{ ...snapshot.users[0], lastSeen: NOW + 1 }],
      }),
      JSON.stringify({
        ...snapshot,
        chats: [{ ...snapshot.chats[0], title: 'a\nforged title' }],
      }),
      JSON.stringify({
        ...snapshot,
        users: Array(10001).fill(snapshot.users[0]),
      }),
      'null',
    ];
    const writes = ram.rename.mock.calls.length;
    for (const content of invalid) {
      ram.files.set(FILE, content);
      expect(() => service(FILE)).toThrow('could not be restored');
      expect(ram.files.get(FILE)).toBe(content);
    }
    expect(ram.rename).toHaveBeenCalledTimes(writes);
  });

  it('rejects oversized or symlinked state before reading it', () => {
    const ram = ramFile('{}');
    ram.fstat.mockReturnValue({
      isFile: () => true,
      size: 8 * 1024 * 1024 + 1,
    } as any);
    expect(() => service(FILE)).toThrow('could not be restored');
    expect(ram.read).not.toHaveBeenCalled();
    ram.lstat.mockReturnValue({ isSymbolicLink: () => true } as any);
    expect(() => service(FILE)).toThrow('could not be restored');
    expect(ram.read).not.toHaveBeenCalled();
  });

  it('preserves the previous snapshot and removes the temporary file if rename fails', () => {
    const ram = ramFile();
    const stats = service(FILE);
    const previous = ram.files.get(FILE);
    ram.rename.mockImplementationOnce(() => {
      throw new Error('rename failed');
    });
    expect(() => stats.observe({ chat: privateChat() })).toThrow(
      'could not be checkpointed',
    );
    expect(ram.files.get(FILE)).toBe(previous);
    expect(ram.files.size).toBe(1);
    expect(ram.unlink).toHaveBeenCalledTimes(1);
  });
});
