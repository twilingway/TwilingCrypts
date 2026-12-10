// Run on the VDS from the release directory. Quotes are real; replies are captured locally.
const runtimeRequire = require('node:module').createRequire('/opt/twilingcrypts-bot/current/package.json');
const { ConfigService } = runtimeRequire('@nestjs/config');
const { HttpService } = runtimeRequire('@nestjs/axios');
const axios = runtimeRequire('axios');
const { TasksService } = runtimeRequire('./dist/src/tasks/tasks.service');
const { TelegramService } = runtimeRequire('./dist/src/telegram/telegram.service');
const fs = require('node:fs');
const https = require('node:https');
const env = runtimeRequire('dotenv').parse(fs.readFileSync('/etc/twilingcrypts-bot/bot.env'));
(async () => {
  const tasks = new TasksService(new ConfigService(env), new HttpService(axios.create({ timeout: 15000 })));
  await tasks.onModuleInit();
  const service = new TelegramService(new ConfigService(env), tasks);
  let answer = '';
  const ctx = { message: { from: { id: 1 } }, telegram: { setMyCommands: async () => true }, reply: async text => { answer = text; return {}; } };
  const checks = [];
  for (const [command, match] of [
    ['/start', 'Welcome to TwilingCryptsBot'], ['/help', '!BTC'],
    ['/index', 'BTC'], ['!BTC', 'binance.com'], ['!ETH', 'binance.com'], ['!TON', 'binance.com'],
  ]) {
    answer = '';
    if (command === '/start') await service.startCommand(ctx);
    else await service.getMessage(command, ctx);
    checks.push({ command, pass: answer.includes(match), replyLength: answer.length });
  }
  const webhook = await new Promise((resolve, reject) => {
    const data = JSON.stringify({ update_id: 0 });
    const req = https.request('https://twilingcrypts-bot.twiling.ru/bot', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'X-Telegram-Bot-Api-Secret-Token': env.TELEGRAM_WEBHOOK_SECRET }, rejectUnauthorized: true,
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', () => reject(new Error('Webhook connection failed')));
    req.setTimeout(15000, () => req.destroy(new Error('Webhook timeout')));
    req.end(data);
  });
  const result = { commands: checks, authenticatedEmptyWebhookHttp: webhook, sentTelegramMessages: 0 };
  console.log(JSON.stringify(result));
  if (checks.some(check => !check.pass) || webhook !== 200) process.exitCode = 1;
})().catch(() => { console.error('Runtime probe failed'); process.exitCode = 1; });
