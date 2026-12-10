"""Read-only credential checks; never print request URLs or API keys."""
import json
import os
import ssl
import sys
import urllib.error
import urllib.request

env = dict(os.environ)
if len(sys.argv) > 1:
    with open(sys.argv[1], encoding='utf-8-sig') as source:
        for line in source:
            key, sep, value = line.strip().partition('=')
            if sep and not key.startswith('#'):
                env[key] = value.strip().strip('\"').strip("'")


def request(name, url, headers=None, kind=None):
    try:
        req = urllib.request.Request(url, headers=headers or {})
        with urllib.request.urlopen(req, timeout=15, context=ssl.create_default_context()) as response:
            status, body = response.status, json.load(response)
    except urllib.error.HTTPError as error:
        status = error.code
        try:
            body = json.load(error)
        except Exception:
            body = {}
    except Exception as error:
        print(json.dumps({'check': name, 'error_type': type(error).__name__}))
        return
    result = {'check': name, 'http': status}
    if kind == 'telegram':
        result['ok'] = body.get('ok')
        data = body.get('result', {})
        result.update({k: data[k] for k in ('username', 'url', 'pending_update_count', 'last_error_message', 'ip_address') if k in data})
    elif kind == 'cmc':
        result['api_status'] = body.get('status')
        result['count'] = len(body.get('data', []))
        result['symbols'] = [item.get('symbol') for item in body.get('data', [])]
    elif isinstance(body, list):
        result['count'] = len(body)
    else:
        result['result'] = body
    print(json.dumps(result))


token = env.get('TELEGRAM_API_TOKEN', '')
request('telegram_getMe', 'https://api.telegram.org/bot' + token + '/getMe', kind='telegram')
request('telegram_webhook', 'https://api.telegram.org/bot' + token + '/getWebhookInfo', kind='telegram')
request('coinmarketcap', 'https://pro-api.coinmarketcap.com/v1/cryptocurrency/listings/latest?start=1&limit=10&convert=USD', {'X-CMC_PRO_API_KEY': env.get('COINMARKETCAP_API', '')}, 'cmc')
request('binance', 'https://api3.binance.com/api/v3/ticker/24hr')
request('bitfinex', 'https://api-pub.bitfinex.com/v2/tickers?symbols=ALL')
