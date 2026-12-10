"""Activate the verified bot release; restart only the bot, with automatic rollback."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import urllib.request

base = Path('/opt/twilingcrypts-bot')
current = base / 'current'
release_name = sys.argv[1] if len(sys.argv) > 1 else '20261210-charts-r1'
assert release_name.startswith('20261210-charts-') and '/' not in release_name
candidate = base / 'releases' / release_name
stage = Path('/root/twilingcrypts-charts-20261210')
old = current.resolve()
assert old != candidate.resolve() and candidate.is_dir()
env_file = Path('/etc/twilingcrypts-bot/bot.env')
backup = stage / ('bot.env.before-' + release_name)
with backup.open('x') as out:
    out.write(env_file.read_text())
backup.chmod(0o600)
env = dict(line.split('=', 1) for line in env_file.read_text().splitlines() if '=' in line and not line.startswith('#'))
source_file = stage / '.env'
source = dict(line.split('=', 1) for line in source_file.read_text(encoding='utf-8-sig').splitlines() if '=' in line and not line.startswith('#')) if source_file.exists() else env
assert source.get('TBANK_TOKEN')
env['TBANK_TOKEN'] = source['TBANK_TOKEN']
env['TBANK_CA_FILE'] = str(current / 'certs/russian_trusted_root_ca.pem')
env['AUTO_UPDATE_MAX_CHATS'] = '100'
env_file.write_text(''.join(f'{key}={value}\n' for key, value in env.items()))
env_file.chmod(0o600)
next_link = base / 'current.next'
assert not next_link.exists() and not next_link.is_symlink()
next_link.symlink_to(candidate)
os.replace(next_link, current)
try:
    subprocess.run(['systemctl', 'restart', 'twilingcrypts-bot'], check=True)
    healthy = False
    for _ in range(40):
        time.sleep(0.5)
        try:
            with urllib.request.urlopen('http://127.0.0.1:3030/api/health', timeout=2) as response:
                result = json.load(response)
                if result.get('cryptoProvider') == 'Bybit' and result.get('charts', {}).get('maxInstruments') == 10:
                    healthy = True
                    break
        except Exception:
            pass
    if not healthy:
        raise RuntimeError('New bot health check failed')
    print(json.dumps({'activeRelease': str(current.resolve()), 'previousRelease': str(old), 'health': result}))
except Exception:
    env_file.write_text(backup.read_text())
    env_file.chmod(0o600)
    next_link.symlink_to(old)
    os.replace(next_link, current)
    subprocess.run(['systemctl', 'restart', 'twilingcrypts-bot'], check=True)
    raise RuntimeError('New bot activation failed; previous release restored') from None
