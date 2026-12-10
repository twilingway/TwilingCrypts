"""Bound VDS logs using journald and logrotate; do not restart applications."""
import datetime
import json
from pathlib import Path
import re
import subprocess


def run(*args):
    return subprocess.run(args, check=True, text=True, capture_output=True).stdout.strip()


def services():
    output = run('systemctl', 'show', 'vps-gateway.service',
                 'twilingcrypts-bot.service', 'nginx.service',
                 'tmeet-conference.service', '--property=Id,MainPID,NRestarts')
    return [dict(line.split('=', 1) for line in block.splitlines() if '=' in line)
            for block in output.split('\n\n')]


stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
backup = Path('/root') / ('tmeet-log-retention-' + stamp)
backup.mkdir(mode=0o700)
before = services()
before_usage = run('du', '-sk', '/var/log')
originals = {}


def write(path, content):
    target = Path(path)
    originals[target] = target.read_bytes() if target.exists() else None
    if target.exists():
        (backup / target.as_posix().lstrip('/').replace('/', '__')).write_bytes(originals[target])
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content)
    target.chmod(0o644)


try:
    write('/etc/systemd/journald.conf.d/80-tmeet-retention.conf', '''[Journal]
SystemMaxUse=128M
SystemMaxFileSize=16M
SystemKeepFree=1G
RuntimeMaxUse=16M
RuntimeMaxFileSize=4M
MaxRetentionSec=7day
MaxFileSec=1day
Compress=yes
''')
    write('/etc/systemd/system/logrotate.timer.d/80-tmeet-hourly.conf', '''[Timer]
OnCalendar=
OnCalendar=hourly
RandomizedDelaySec=5m
AccuracySec=1m
Persistent=true
''')
    for name in ('rsyslog', 'ufw'):
        path = Path('/etc/logrotate.d') / name
        content = path.read_text()
        content, count = re.subn(r'(?m)^[ \t]*(?:daily|weekly)(?:[ \t]+\d+)?[ \t]*$', '\tdaily', content)
        assert count == 1, 'Unexpected rotation configuration: ' + name
        content, count = re.subn(r'(?m)^[ \t]*rotate[ \t]+\d+[ \t]*$', '\trotate 7', content)
        assert count == 1, 'Unexpected archive configuration: ' + name
        if re.search(r'(?m)^[ \t]*maxsize\b', content):
            content = re.sub(r'(?m)^[ \t]*maxsize[^\n]*', '\tmaxsize 20M', content)
        else:
            content = content.replace('\tdaily\n', '\tdaily\n\tmaxsize 20M\n', 1)
        write(path, content)
    path = Path('/etc/logrotate.d/nginx')
    content = path.read_text()
    if re.search(r'(?m)^[ \t]*maxsize\b', content):
        content = re.sub(r'(?m)^[ \t]*maxsize[^\n]*', '\tmaxsize 20M', content)
    else:
        content, count = re.subn(r'(?m)^([ \t]*)daily[ \t]*$', r'\1daily\n\1maxsize 20M', content)
        assert count == 1, 'Unexpected nginx rotation configuration'
    write(path, content)
    preview = subprocess.run(['logrotate', '--debug', '/etc/logrotate.conf'],
                             text=True, capture_output=True)
    (backup / 'logrotate-validation.txt').write_text(preview.stdout + preview.stderr)
    preview.check_returncode()
    run('systemctl', 'daemon-reload')
    run('systemctl', 'reload', 'systemd-journald.service')
    run('systemctl', 'restart', 'logrotate.timer')
    run('journalctl', '--rotate', '--vacuum-size=128M', '--vacuum-time=7d')
    run('systemctl', 'start', 'logrotate.service')
    after = services()
    assert before == after, 'Application process identity changed during configuration'
    result = {
        'backup': str(backup), 'servicesBefore': before, 'servicesAfter': after,
        'applicationsUnchanged': before == after,
        'logUsageBeforeKiB': int(before_usage.split()[0]),
        'logUsageAfterKiB': int(run('du', '-sk', '/var/log').split()[0]),
        'journalUsage': run('journalctl', '--disk-usage'),
        'rotationStatus': run('systemctl', 'show', 'logrotate.service',
                              '--property=Result,ExecMainStatus'),
        'timerStatus': run('systemctl', 'show', 'logrotate.timer',
                           '--property=ActiveState,NextElapseUSecRealtime,LastTriggerUSec'),
    }
    (backup / 'result.json').write_text(json.dumps(result, indent=2))
    print(json.dumps(result))
except Exception:
    for path, content in originals.items():
        if content is None:
            path.unlink(missing_ok=True)
        else:
            path.write_bytes(content)
    subprocess.run(['systemctl', 'daemon-reload'], capture_output=True)
    subprocess.run(['systemctl', 'reload', 'systemd-journald.service'], capture_output=True)
    subprocess.run(['systemctl', 'restart', 'logrotate.timer'], capture_output=True)
    raise
