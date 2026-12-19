import json
import unittest
from unittest.mock import patch
import bot_watchdog as wd


class WatchdogTests(unittest.TestCase):
    def setUp(self):
        self.state = {}
        self.instance = self.mock('instance', 'bot-a')
        self.probe = self.mock('probe', 'queue')
        self.control = self.mock('systemctl', '')
        self.mock('save', None)

    def mock(self, name, result):
        context = patch.object(wd, name, return_value=result)
        self.addCleanup(context.stop)
        return context.start()

    def check(self, *times):
        for now in times:
            wd.monitor(self.state, now)

    def test_confirm_then_restart_and_notify_once(self):
        self.check(0, 5)
        self.control.assert_not_called()
        self.check(15, 30, 45)
        self.control.assert_called_once_with('try-restart', '--no-block')
        with patch.object(wd, 'notify', return_value=True) as notify:
            wd.deliver(self.state, 45)
            wd.deliver(self.state, 60)
            notify.assert_called_once()
            self.assertIn('Очередь', notify.call_args.args[0])

    def test_no_restart_if_pid_changes_or_queue_recovers(self):
        self.check(0)
        self.instance.return_value = 'bot-b'
        self.check(15)
        self.probe.side_effect = ['queue', None]
        self.check(30)
        self.control.assert_not_called()
        self.assertNotIn('failure', self.state)

    def test_http_grace_period_and_intentional_stop(self):
        self.probe.return_value = 'http'
        self.check(0, 15, 30, 45)
        self.control.assert_not_called()
        self.instance.return_value = None
        self.check(65, 80)
        self.control.assert_not_called()
        self.instance.return_value = 'bot-b'
        self.check(90, 150)
        self.control.assert_called_once()

    def test_restart_budget_and_cooldown(self):
        self.check(0, 15, 30, 60, 120, 194)
        self.assertEqual(self.control.call_count, 1)
        self.check(195, 220, 400, 450, 480)
        self.assertEqual(self.control.call_count, 2)
        self.assertEqual(len(self.state['outbox']), 3)
        self.check(916)
        self.assertEqual(self.control.call_count, 3)

    def test_failed_notification_retries_and_expires(self):
        wd.alert(self.state, 'test')
        with patch.object(wd, 'notify', return_value=False) as send:
            for now in (0, 1, 29, 30, 90, 210, 450, 750, 999):
                wd.deliver(self.state, now)
            self.assertEqual(send.call_count, 6)
            self.assertFalse(self.state['outbox'])

    def test_owner_only_no_redirects(self):
        with patch.dict(wd.os.environ, {'TELEGRAM_ADMIN_USER_ID': '-123',
                                        'TELEGRAM_API_TOKEN': 'fake'}, clear=True), \
                patch.object(wd.http.client, 'HTTPSConnection') as connect:
            self.assertFalse(wd.notify('test'))
            connect.assert_not_called()
            wd.os.environ['TELEGRAM_ADMIN_USER_ID'] = '123'
            response = connect.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"ok":true}'
            self.assertTrue(wd.notify('test'))
            args = connect.return_value.request.call_args.args
            self.assertEqual(json.loads(args[2]), {'chat_id': 123, 'text': 'test'})
            response.status = 302
            self.assertFalse(wd.notify('test'))
            self.assertEqual(connect.call_count, 2)

    def test_read_local_health(self):
        with patch.object(wd.http.client, 'HTTPConnection') as connect:
            response = connect.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"updates":{"telegramQueueStalled":true}}'
            self.assertEqual(real_probe(), 'queue')
            response.read.return_value = b'{"updates":{"telegramQueueStalled":false,"telegramRetryAfterMs":90000}}'
            self.assertIsNone(real_probe())
            response.read.side_effect = TimeoutError
            self.assertEqual(real_probe(), 'http')


real_probe = wd.probe
if __name__ == '__main__':
    unittest.main()
