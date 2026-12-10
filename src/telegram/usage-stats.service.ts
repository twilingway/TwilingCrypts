import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import * as fs from 'fs';

export type UsagePeriod = 'hour' | 'day' | 'week' | 'month';
export const USAGE_PERIODS: ReadonlyArray<{
  key: UsagePeriod;
  label: string;
  milliseconds: number;
}> = [
  { key: 'hour', label: '1ч', milliseconds: 60 * 60 * 1000 },
  { key: 'day', label: '24ч', milliseconds: 24 * 60 * 60 * 1000 },
  { key: 'week', label: '7д', milliseconds: 7 * 24 * 60 * 60 * 1000 },
  { key: 'month', label: '30д', milliseconds: 30 * 24 * 60 * 60 * 1000 },
];

export type UsageChatType = 'private' | 'group' | 'supergroup' | 'channel';
export interface UsageChatMetadata {
  id: number;
  type: UsageChatType;
  title: string;
  username?: string;
}
export interface UsageUser {
  id: number;
  name: string;
  username?: string;
  lastSeen: number;
  lastChatId?: number;
}
export interface UsageChat extends UsageChatMetadata {
  // Zero means that this kind of activity has never occurred.
  lastSeen: number;
  lastSubscriptionAt: number;
}
interface StoredChat extends UsageChat {
  // Metadata retention is independent of request/subscription activity.
  rememberedAt: number;
}
interface UsageSnapshot {
  version: 1;
  startedAt: number;
  users: UsageUser[];
  chats: StoredChat[];
  updates: Array<[number, number]>;
}

const HOUR = 60 * 60 * 1000;
const RETENTION = 30 * 24 * HOUR;
const MAX_USERS = 10000;
const MAX_CHATS = 1000;
const MAX_UPDATES = 4096;
const MAX_BYTES = 8 * 1024 * 1024;
const DIRECTORY = '/run/twilingcrypts-bot';
const FILE = `${DIRECTORY}/usage.json`;
const TMPFS_MAGIC = 0x01021994;
const CHAT_TYPES: UsageChatType[] = [
  'private',
  'group',
  'supergroup',
  'channel',
];

/** Bounded rolling unique counts; no messages, command arguments or tokens. */
@Injectable()
export class UsageStatsService {
  public startedAt: number;
  private readonly users = new Map<number, UsageUser>();
  private readonly chats = new Map<number, StoredChat>();
  private readonly updates = new Map<number, number>();
  private readonly file?: string;

  constructor(config: ConfigService) {
    this.startedAt = Date.now();
    const configured = config.get<unknown>('USAGE_STATS_FILE');
    if (configured === undefined || configured === null || configured === '')
      return;
    if (configured !== FILE)
      throw new Error('Usage statistics require their dedicated tmpfs file');
    this.file = FILE;
    this.requireTmpfs();
    const snapshot = this.readSnapshot();
    if (snapshot === undefined) {
      // Preserve the original start even if the first process had no requests.
      this.persist();
    } else {
      this.restore(snapshot, Date.now());
      if (this.pruneState(Date.now())) this.persist();
    }
  }

  observe(input: {
    at?: number;
    user?: { id: number; name: string; username?: string };
    chat: UsageChatMetadata;
    updateId?: number;
  }): void {
    const now = Date.now();
    const at = input.at ?? now;
    if (!this.acceptTime(at, now)) return;
    const meta = this.normalizeChat(input.chat);
    if (!meta) return;
    const updateId = this.validUpdateId(input.updateId)
      ? input.updateId
      : undefined;
    if (updateId !== undefined && this.updates.has(updateId)) return;

    let changed = this.pruneState(now);
    if (updateId !== undefined) {
      this.updates.set(updateId, at);
      if (this.updates.size > MAX_UPDATES)
        this.updates.delete(this.updates.keys().next().value);
      changed = true;
    }
    const previousChat = this.chats.get(meta.id);
    const chat: StoredChat = previousChat
      ? {
          ...previousChat,
          ...(at >= previousChat.rememberedAt ? meta : {}),
          lastSeen: Math.max(previousChat.lastSeen, at),
          rememberedAt: Math.max(previousChat.rememberedAt, at),
        }
      : { ...meta, lastSeen: at, lastSubscriptionAt: 0, rememberedAt: at };
    // Explicitly remove a previous username if Telegram no longer returns it.
    if (at >= (previousChat?.rememberedAt ?? 0) && !meta.username)
      delete chat.username;
    if (!this.equal(previousChat, chat)) {
      this.chats.set(meta.id, chat);
      changed = true;
    }

    if (input.user && this.validUserId(input.user.id)) {
      const previousUser = this.users.get(input.user.id);
      if (!previousUser || at >= previousUser.lastSeen) {
        const user: UsageUser = {
          id: input.user.id,
          name: this.cleanText(input.user.name, 96) || String(input.user.id),
          ...this.username(input.user.username),
          lastSeen: at,
          lastChatId: meta.id,
        };
        if (!this.equal(previousUser, user)) {
          this.users.set(user.id, user);
          changed = true;
        }
      }
    }
    changed = this.enforceLimits() || changed;
    if (changed) this.persist();
  }

  rememberChat(meta: UsageChatMetadata): void {
    const normalized = this.normalizeChat(meta);
    if (!normalized) return;
    const now = Date.now();
    let changed = this.pruneState(now);
    const previous = this.chats.get(normalized.id);
    const chat: StoredChat = {
      ...normalized,
      lastSeen: previous?.lastSeen ?? 0,
      lastSubscriptionAt: previous?.lastSubscriptionAt ?? 0,
      rememberedAt: now,
    };
    if (!this.equal(previous, chat)) {
      this.chats.set(chat.id, chat);
      changed = true;
    }
    changed = this.enforceLimits() || changed;
    if (changed) this.persist();
  }

  touchSubscriptions(chatIds: number[], at = Date.now()): void {
    const now = Date.now();
    if (!this.acceptTime(at, now)) return;
    let changed = this.pruneState(now);
    for (const id of chatIds) {
      const chat = this.chats.get(id);
      if (!chat || at <= chat.lastSubscriptionAt) continue;
      chat.lastSubscriptionAt = at;
      changed = true;
    }
    if (changed) this.persist();
  }

  summary(
    period: UsagePeriod,
    now = Date.now(),
  ): {
    users: number;
    chats: number;
    privateChats: number;
    groups: number;
    channels: number;
  } {
    const chats = this.listChats(period, now);
    return {
      users: this.listUsers(period, now).length,
      chats: chats.length,
      privateChats: chats.filter((chat) => chat.type === 'private').length,
      groups: chats.filter(
        (chat) => chat.type === 'group' || chat.type === 'supergroup',
      ).length,
      channels: chats.filter((chat) => chat.type === 'channel').length,
    };
  }

  listUsers(period: UsagePeriod, now = Date.now()): UsageUser[] {
    const cutoff = this.cutoff(period, now);
    return [...this.users.values()]
      .filter((user) => this.inWindow(user.lastSeen, cutoff, now))
      .sort((a, b) => b.lastSeen - a.lastSeen || a.id - b.id)
      .map((user) => ({ ...user }));
  }

  listChats(period: UsagePeriod, now = Date.now()): UsageChat[] {
    const cutoff = this.cutoff(period, now);
    return [...this.chats.values()]
      .filter(
        (chat) =>
          this.inWindow(chat.lastSeen, cutoff, now) ||
          this.inWindow(chat.lastSubscriptionAt, cutoff, now),
      )
      .sort(
        (a, b) => this.chatActivity(b) - this.chatActivity(a) || a.id - b.id,
      )
      .map(({ rememberedAt: _rememberedAt, ...chat }) => ({ ...chat }));
  }

  getChat(id: number): UsageChatMetadata | undefined {
    const chat = this.chats.get(id);
    if (!chat) return undefined;
    return {
      id: chat.id,
      type: chat.type,
      title: chat.title,
      ...this.username(chat.username),
    };
  }

  prune(now = Date.now()): void {
    if (!Number.isSafeInteger(now) || now <= 0)
      throw new Error('Invalid usage statistics time');
    if (this.pruneState(now)) this.persist();
  }

  private cutoff(period: UsagePeriod, now: number): number {
    const duration = USAGE_PERIODS.find((item) => item.key === period);
    if (!duration || !Number.isSafeInteger(now) || now <= 0)
      throw new Error('Invalid usage statistics period or time');
    return now - duration.milliseconds;
  }

  private inWindow(at: number, cutoff: number, now: number): boolean {
    return at > 0 && at >= cutoff && at <= now;
  }

  private acceptTime(at: number, now: number): boolean {
    return (
      Number.isSafeInteger(at) && at > 0 && at >= now - RETENTION && at <= now
    );
  }

  private chatActivity(chat: UsageChat): number {
    return Math.max(chat.lastSeen, chat.lastSubscriptionAt);
  }

  private pruneState(now: number): boolean {
    const cutoff = now - RETENTION;
    let changed = false;
    for (const [id, user] of this.users) {
      if (user.lastSeen < cutoff) {
        this.users.delete(id);
        changed = true;
      }
    }
    for (const [id, chat] of this.chats) {
      if (Math.max(this.chatActivity(chat), chat.rememberedAt) < cutoff) {
        this.chats.delete(id);
        changed = true;
      }
    }
    for (const [id, at] of this.updates) {
      if (at < cutoff) {
        this.updates.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  private enforceLimits(): boolean {
    let changed = false;
    if (this.users.size > MAX_USERS) {
      const users = [...this.users.values()].sort(
        (a, b) => a.lastSeen - b.lastSeen || a.id - b.id,
      );
      for (const user of users.slice(0, this.users.size - MAX_USERS))
        this.users.delete(user.id);
      changed = true;
    }
    if (this.chats.size > MAX_CHATS) {
      const chats = [...this.chats.values()].sort(
        (a, b) =>
          Math.max(this.chatActivity(a), a.rememberedAt) -
            Math.max(this.chatActivity(b), b.rememberedAt) || a.id - b.id,
      );
      for (const chat of chats.slice(0, this.chats.size - MAX_CHATS))
        this.chats.delete(chat.id);
      changed = true;
    }
    return changed;
  }

  private normalizeChat(
    meta: UsageChatMetadata,
  ): UsageChatMetadata | undefined {
    if (!meta || !this.validChatId(meta.id) || !CHAT_TYPES.includes(meta.type))
      return undefined;
    return {
      id: meta.id,
      type: meta.type,
      title: this.cleanText(meta.title, 128) || String(meta.id),
      ...this.username(meta.username),
    };
  }

  private cleanText(value: unknown, length: number): string {
    if (typeof value !== 'string') return '';
    // Bound work before Unicode normalization, and never split a surrogate pair.
    const cleaned = value
      .slice(0, length * 4)
      .normalize('NFKC')
      .replace(
        /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,
        ' ',
      )
      .replace(/\s+/gu, ' ')
      .trim();
    return Array.from(cleaned).slice(0, length).join('').trim();
  }

  private username(value: unknown): { username?: string } {
    if (typeof value !== 'string') return {};
    const username = value.trim().replace(/^@/, '');
    return /^[a-zA-Z0-9_]{1,32}$/.test(username) ? { username } : {};
  }

  private validChatId(value: unknown): value is number {
    return Number.isSafeInteger(value) && value !== 0;
  }

  private validUserId(value: unknown): value is number {
    return Number.isSafeInteger(value) && (value as number) > 0;
  }

  private validUpdateId(value: unknown): value is number {
    return Number.isSafeInteger(value) && (value as number) >= 0;
  }

  private equal(a: unknown, b: unknown): boolean {
    if (!a || !b) return a === b;
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const keys = Object.keys(left);
    return (
      keys.length === Object.keys(right).length &&
      keys.every((key) => left[key] === right[key])
    );
  }

  private requireTmpfs(): void {
    try {
      if (fs.statfsSync(DIRECTORY).type !== TMPFS_MAGIC) throw new Error();
    } catch {
      throw new Error('Usage statistics require their dedicated tmpfs file');
    }
  }

  private readSnapshot(): unknown {
    let descriptor: number | undefined;
    try {
      // Never follow a final-component symlink out of the verified RAM mount.
      if (fs.lstatSync(FILE).isSymbolicLink()) throw new Error();
      descriptor = fs.openSync(
        FILE,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
      );
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error();
      const content = fs.readFileSync(descriptor, 'utf8');
      if (Buffer.byteLength(content) > MAX_BYTES) throw new Error();
      return JSON.parse(content);
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined;
      throw new Error('Usage statistics could not be restored');
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  }

  private restore(value: unknown, now: number): void {
    try {
      if (
        !this.keys(value, ['version', 'startedAt', 'users', 'chats', 'updates'])
      )
        throw new Error();
      const snapshot = value as UsageSnapshot;
      if (
        snapshot.version !== 1 ||
        !this.storedTime(snapshot.startedAt, now, false) ||
        !Array.isArray(snapshot.users) ||
        snapshot.users.length > MAX_USERS ||
        !Array.isArray(snapshot.chats) ||
        snapshot.chats.length > MAX_CHATS ||
        !Array.isArray(snapshot.updates) ||
        snapshot.updates.length > MAX_UPDATES
      )
        throw new Error();
      for (const user of snapshot.users) {
        if (
          !this.keys(
            user,
            ['id', 'name', 'lastSeen'],
            ['username', 'lastChatId'],
          ) ||
          !this.validUserId(user.id) ||
          this.users.has(user.id) ||
          !user.name ||
          this.cleanText(user.name, 96) !== user.name ||
          !this.validStoredUsername(user) ||
          !this.storedTime(user.lastSeen, now, false) ||
          (user.lastChatId !== undefined && !this.validChatId(user.lastChatId))
        )
          throw new Error();
        this.users.set(user.id, { ...user });
      }
      for (const chat of snapshot.chats) {
        if (
          !this.keys(
            chat,
            [
              'id',
              'type',
              'title',
              'lastSeen',
              'lastSubscriptionAt',
              'rememberedAt',
            ],
            ['username'],
          ) ||
          !this.validChatId(chat.id) ||
          this.chats.has(chat.id) ||
          !CHAT_TYPES.includes(chat.type) ||
          !chat.title ||
          this.cleanText(chat.title, 128) !== chat.title ||
          !this.validStoredUsername(chat) ||
          !this.storedTime(chat.lastSeen, now, true) ||
          !this.storedTime(chat.lastSubscriptionAt, now, true) ||
          !this.storedTime(chat.rememberedAt, now, false)
        )
          throw new Error();
        this.chats.set(chat.id, { ...chat });
      }
      for (const update of snapshot.updates) {
        if (
          !Array.isArray(update) ||
          update.length !== 2 ||
          !this.validUpdateId(update[0]) ||
          this.updates.has(update[0]) ||
          !this.storedTime(update[1], now, false)
        )
          throw new Error();
        this.updates.set(update[0], update[1]);
      }
      this.startedAt = snapshot.startedAt;
    } catch {
      throw new Error('Usage statistics could not be restored');
    }
  }

  private storedTime(value: unknown, now: number, allowZero: boolean): boolean {
    return (
      Number.isSafeInteger(value) &&
      (value as number) >= (allowZero ? 0 : 1) &&
      (value as number) <= now
    );
  }

  private validStoredUsername(value: { username?: string }): boolean {
    return (
      value.username === undefined ||
      this.username(value.username).username === value.username
    );
  }

  private keys(
    value: unknown,
    required: string[],
    optional: string[] = [],
  ): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return false;
    const record = value as Record<string, unknown>;
    return (
      required.every((key) =>
        Object.prototype.hasOwnProperty.call(record, key),
      ) &&
      Object.keys(record).every(
        (key) => required.includes(key) || optional.includes(key),
      )
    );
  }

  private persist(): void {
    if (!this.file) return;
    this.requireTmpfs();
    const snapshot: UsageSnapshot = {
      version: 1,
      startedAt: this.startedAt,
      users: [...this.users.values()],
      chats: [...this.chats.values()],
      updates: [...this.updates.entries()],
    };
    const content = JSON.stringify(snapshot);
    if (Buffer.byteLength(content) > MAX_BYTES)
      throw new Error('Usage statistics exceed their memory limit');
    const temporary = `${FILE}.${process.pid}.${randomBytes(8).toString(
      'hex',
    )}.tmp`;
    let descriptor: number | undefined;
    let created = false;
    try {
      descriptor = fs.openSync(
        temporary,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          (fs.constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      created = true;
      fs.fchmodSync(descriptor, 0o600);
      fs.writeFileSync(descriptor, content, { encoding: 'utf8' });
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = undefined;
      fs.renameSync(temporary, FILE);
      created = false;
    } catch {
      throw new Error('Usage statistics could not be checkpointed');
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
      if (created) {
        try {
          fs.unlinkSync(temporary);
        } catch {
          // Preserve the original write error; the old snapshot stays intact.
        }
      }
    }
  }
}
