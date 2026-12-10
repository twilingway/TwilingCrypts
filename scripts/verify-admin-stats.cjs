// Server-side verification: read-only metadata calls; all replies stay in memory.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(process.argv[2]);
const runtime = require('node:module').createRequire(path.join(root, 'package.json'));
runtime('reflect-metadata');
const env = runtime('dotenv').parse(fs.readFileSync(process.argv[3]));
const owner = JSON.parse(fs.readFileSync(process.argv[4], 'utf8'));
const { ConfigService } = runtime('@nestjs/config');
const { Telegraf } = runtime('telegraf');
const { UsageStatsService } = runtime('./dist/src/telegram/usage-stats.service');
const { AdminStatsService } = runtime('./dist/src/telegram/admin-stats.service');
const { BotPostsService } = runtime('./dist/src/telegram/bot-posts.service');
const { TelegramService, BOT_COMMANDS } = runtime('./dist/src/telegram/telegram.service');

(async () => {
  assert(Number.isSafeInteger(owner.id) && owner.id > 0);
  if (process.argv.includes('--require-configured'))
    assert.equal(env.TELEGRAM_ADMIN_USER_ID, String(owner.id));
  const config = new ConfigService({ ...env,
    TELEGRAM_ADMIN_USER_ID: String(owner.id), USAGE_STATS_FILE: '',
    POSTS_STATE_FILE: '/run/twilingcrypts-bot/posts.json',
  });
  const usage = new UsageStatsService(config);
  const posts = new BotPostsService(config);
  const api = new Telegraf(env.TELEGRAM_API_TOKEN).telegram;
  const menus = [];
  const bot = { use: () => {}, telegram: {
    getChat: id => api.getChat(id),
    setMyCommands: async (commands, extra) => { menus.push({ commands, extra }); },
  } };
  const admin = new AdminStatsService(config, usage, posts, bot);
  const router = new TelegramService(config, {}, {}, {}, posts, admin);
  function ctx(actor, type = 'private') {
    const sent = [], edits = [];
    return { sent, edits,
      chat: { id: type === 'private' ? actor : -1000000001, type },
      from: { id: actor, username: 'TwilingWay', first_name: 'Owner' },
      reply: async (text, extra) => { sent.push({ text, extra }); return { message_id: 1 }; },
      editMessageText: async (text, extra) => { edits.push({ text, extra }); return true; },
      answerCbQuery: async () => {},
    };
  }
  const own = ctx(owner.id);
  await router.getMessage('/stats', own);
  assert.equal(own.sent.length, 1);
  assert.equal(own.sent[0].extra.protect_content, true);
  assert(own.sent[0].text.includes('Статистика'));
  assert(own.sent[0].text.includes('UTC+4'));
  const legacy = ctx(owner.id);
  await router.getMessage('/statusinfo', legacy);
  assert.equal(legacy.sent.length, 1);
  const other = ctx(owner.id + 1);
  await router.getMessage('/stats', other);
  await router.getMessage('/statusinfo', other);
  assert.equal(other.sent.length, 0);
  const group = ctx(owner.id, 'supergroup');
  await router.getMessage('/stats', group);
  await router.getMessage('/statusinfo', group);
  assert.equal(group.sent.length, 0);
  for (const target of [other, group]) {
    target.callbackQuery = { data: 'stats:day:users:0', message: { message_id: 1, chat: target.chat } };
    await admin.onStatsAction(target);
    assert.equal(target.edits.length, 0);
  }
  const views = ['summary', 'users', 'chats', 'subscriptions'];
  for (const view of views) {
    own.callbackQuery = { data: `stats:day:${view}:0`, message: { message_id: 1, chat: own.chat } };
    await admin.onStatsAction(own);
  }
  assert.equal(own.edits.length, views.length);
  assert(own.edits.every(item => item.extra.reply_markup.inline_keyboard.length >= 3));
  await admin.registerMenu(BOT_COMMANDS);
  assert.equal(menus.length, 1);
  assert.equal(menus[0].extra.scope.type, 'chat');
  assert.equal(menus[0].extra.scope.chat_id, owner.id);
  assert(menus[0].commands.some(item => item.command === 'stats'));
  assert(!BOT_COMMANDS.some(item => ['stats', 'statusinfo', 'btc', 'eth', 'sber', 'gazp'].includes(item.command)));
  console.log(JSON.stringify({ ownerPrivateAllowed: true, legacyAliasAllowed: true,
    otherPrivateDenied: true, ownerGroupDenied: true, unauthorizedCallbacksDenied: true,
    protectedReports: true, reportViewsChecked: views, ownerMenuScoped: true,
    globalCommands: BOT_COMMANDS.map(item => item.command),
    namedChatsInReport: usage.listChats('day').length,
    ownerConfiguredInEnvironment: env.TELEGRAM_ADMIN_USER_ID === String(owner.id),
    telegramMessagesSent: 0, productionUsageStateModified: false }));
})().catch(() => { console.error('Admin statistics verification failed'); process.exitCode = 1; });
