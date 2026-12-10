"""Collect deployment metadata without reading credentials or printing journal contents."""
import hashlib
import json
import pathlib
import socket
import ssl
import subprocess
import urllib.request
from datetime import datetime, timezone


def unit(name):
    raw = subprocess.check_output(['systemctl', 'show', name, '-p', 'ActiveState', '-p', 'MainPID', '-p', 'NRestarts', '-p', 'MemoryCurrent', '-p', 'User', '-p', 'UnitFileState'], text=True)
    return dict(line.split('=', 1) for line in raw.splitlines() if '=' in line)


def http(url):
    try:
        with urllib.request.urlopen(url, timeout=15, context=ssl.create_default_context()) as response:
            data = response.read()
            return {'http': response.status, **({'body': json.loads(data)} if url.endswith('/api/health') else {})}
    except Exception as error:
        return {'errorType': type(error).__name__}


domain = 'twilingcrypts-bot.twiling.ru'
with socket.create_connection((domain, 443), timeout=15) as connection:
    with ssl.create_default_context().wrap_socket(connection, server_hostname=domain) as secure:
        cert = secure.getpeercert()
        certificate = {'protocol': secure.version(), 'expires': cert['notAfter'], 'subjectAltName': cert['subjectAltName']}

journal = subprocess.check_output(['journalctl', '-u', 'twilingcrypts-bot', '--since', '2026-12-10 08:50:00 UTC', '--no-pager', '-o', 'cat'], text=True)
result = {
    'at': datetime.now(timezone.utc).isoformat(),
    'bot': unit('twilingcrypts-bot'),
    'gateway': unit('vps-gateway'),
    'health': http('https://' + domain + '/api/health'),
    'botSite': http('https://' + domain + '/'),
    'tmeet': http('https://tmeet.ru/'),
    'mtp': http('https://mtp.twiling.ru/'),
    'tls': certificate,
    'webhookRegisteredInJournal': 'Telegram webhook registered' in journal,
    'journalErrorLines': sum('ERROR' in line or 'Unhandled' in line for line in journal.splitlines()),
    'runtimeArchiveSha256': hashlib.sha256(pathlib.Path('/root/twilingcrypts-migration-20261210/twilingcrypts-runtime-20261210.tgz').read_bytes()).hexdigest(),
    'mainSha256': hashlib.sha256(pathlib.Path('/opt/twilingcrypts-bot/current/dist/src/main.js').read_bytes()).hexdigest(),
}
print(json.dumps(result, indent=2))
