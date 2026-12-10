// Run using an executable selected by the existing tmeet application rules.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';
const fs = require('node:fs');
const https = require('node:https');
const crypto = require('node:crypto');
const path = require('node:path');
const env = require('dotenv').parse(fs.readFileSync(path.join(__dirname, '../.env')));
const appDir = path.join(process.env.APPDATA, 'meet.twiling.ru');
function stats() {
  const file = fs.openSync(path.join(appDir, 'engine.log'), 'r');
  try {
    const size = fs.fstatSync(file).size;
    const buf = Buffer.alloc(Math.min(size, 256 * 1024));
    fs.readSync(file, buf, 0, buf.length, size - buf.length);
    return buf.toString().split('\n').flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    }).findLast(item => item.event === 'stats');
  } finally { fs.closeSync(file); }
}
function profileHash() {
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(appDir, 'profile.json'))).digest('hex');
}
function get(hostname, requestPath, headers = {}) {
  return new Promise(resolve => {
    const request = https.get({ hostname, path: requestPath, headers, family: 4, rejectUnauthorized: true, agent: false }, response => {
      let text = '';
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => {
        try { resolve({ http: response.statusCode, body: JSON.parse(text) }); }
        catch { resolve({ http: response.statusCode, body: text.trim() }); }
      });
      response.on('error', () => resolve({ error: 'response_error' }));
    });
    request.setTimeout(15000, () => request.destroy(new Error('timeout')));
    request.on('error', error => resolve({ error: error.code || 'network_error' }));
  });
}
(async () => {
  const before = stats();
  const hash = profileHash();
  const ip = await get('api.ipify.org', '/?format=json');
  const telegram = await get('api.telegram.org', '/bot' + env.TELEGRAM_API_TOKEN + '/getMe');
  const webhook = await get('api.telegram.org', '/bot' + env.TELEGRAM_API_TOKEN + '/getWebhookInfo');
  const health = await get('twilingcrypts-bot.twiling.ru', '/api/health');
  const cmc = await get('pro-api.coinmarketcap.com', '/v1/cryptocurrency/listings/latest?start=1&limit=10&convert=USD', { 'X-CMC_PRO_API_KEY': env.COINMARKETCAP_API });
  await new Promise(resolve => setTimeout(resolve, 6000));
  const after = stats();
  const ownTraffic = (after?.appTraffic || []).filter?.(item => JSON.stringify(item).toLowerCase().includes('codex-twilingcrypts-probe'));
  const result = {
    at: new Date().toISOString(), executable: process.execPath,
    egress: ip.body, egressMatchesGateway: ip.body?.ip === '80.85.246.160',
    telegram: { http: telegram.http, ok: telegram.body?.ok, username: telegram.body?.result?.username, error: telegram.error },
    webhook: { http: webhook.http, pending: webhook.body?.result?.pending_update_count, ip: webhook.body?.result?.ip_address },
    health: { http: health.http, body: health.body, error: health.error },
    coinmarketcap: { http: cmc.http, errorCode: cmc.body?.status?.error_code, count: cmc.body?.data?.length, error: cmc.error },
    profileUnchanged: hash === profileHash(),
    tunnel: { before: before?.time, after: after?.time, outBytesDelta: after?.tunnelOutBytes - before?.tunnelOutBytes, inBytesDelta: after?.tunnelInBytes - before?.tunnelInBytes, activeLinks: after?.transport?.activeLinks, ownTraffic, appTrafficType: typeof after?.appTraffic },
  };
  console.log(JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(__dirname, '../artifacts/vpn-probe-result.json'), JSON.stringify(result, null, 2));
  if (!result.egressMatchesGateway || !result.telegram.ok || health.http !== 200 || cmc.http !== 200 || !result.profileUnchanged) process.exitCode = 1;
})();
