#!/bin/sh
set -eu
stage=/root/twilingcrypts-migration-20261210
release=/opt/twilingcrypts-bot/releases/20261210-restore
test ! -e /opt/twilingcrypts-bot/current
test ! -e "$release"
if ! id twilingcrypts >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin twilingcrypts
fi
install -d -m 755 "$release"
install -d -m 700 /etc/twilingcrypts-bot
tar -xzf "$stage/twilingcrypts-runtime-20261210.tgz" -C "$release"
tar -xzf "$stage/npm-bootstrap-20261210.tgz" -C "$stage"
cd "$release"
node --max-old-space-size=128 "$stage/npm/bin/npm-cli.js" ci --omit=dev --ignore-scripts --no-audit --no-fund --maxsockets=2 --cache "$stage/npm-cache"
python3 - <<'PY'
import secrets
from pathlib import Path
source = Path('/root/twilingcrypts-migration-20261210/.env').read_text(encoding='utf-8-sig')
env = dict(line.split('=', 1) for line in source.splitlines() if '=' in line and not line.startswith('#'))
env.update(TELEGRAM_WEBHOOK_DOMAIN='https://twilingcrypts-bot.twiling.ru', TELEGRAM_WEBHOOK_SECRET=secrets.token_urlsafe(32), TELEGRAM_WEBHOOK_IP='80.85.246.160', TELEGRAM_WEBHOOK_PORT='3031', HOST='127.0.0.1', PORT='3030')
target = Path('/etc/twilingcrypts-bot/bot.env')
with target.open('x') as out:
    out.write(''.join(f'{key}={value}\n' for key, value in env.items()))
target.chmod(0o600)
PY
chmod -R go-w "$release"
ln -s "$release" /opt/twilingcrypts-bot/current
install -m 644 "$stage/twilingcrypts-bot.service" /etc/systemd/system/twilingcrypts-bot.service
systemctl daemon-reload
systemctl enable --now twilingcrypts-bot.service
echo 'Bot service installed; gateway was not restarted.'
