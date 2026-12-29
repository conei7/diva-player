from datetime import datetime, timedelta, timezone
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location('health', Path(__file__).with_name('collect-sbc-runtime-health.py'))
health = importlib.util.module_from_spec(spec)
spec.loader.exec_module(health)


class CapacityReportRefreshTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 10, 24, tzinfo=timezone.utc)

    def test_compaction_and_restore_invalidate_a_fresh_capacity_inventory(self):
        with tempfile.TemporaryDirectory() as temp:
            summary = Path(temp) / 'scan.json'
            info = {'checkedAt': self.now.isoformat(), 'scanCache': {'retainedBytes': 2000}}
            for retained in (100, 4000):
                summary.write_text(json.dumps({'status': 'success', 'retainedBytes': retained}))
                self.assertTrue(health.capacity_report_needs_refresh(info, self.now, summary))
            summary.write_text(json.dumps({'status': 'success', 'retainedBytes': 2000}))
            self.assertFalse(health.capacity_report_needs_refresh(info, self.now, summary))
            self.assertFalse(health.capacity_report_needs_refresh({'checkedAt': self.now.isoformat()}, self.now, summary))
            self.assertTrue(health.capacity_report_needs_refresh(info, self.now + timedelta(minutes=5), summary))

    def test_unavailable_summary_keeps_the_bounded_cache_expiry(self):
        with tempfile.TemporaryDirectory() as temp:
            summary = Path(temp) / 'scan.json'
            info = {'checkedAt': self.now.isoformat()}
            for payload in (None, 'broken', '[]', '{"status":"unknown","retainedBytes":0}'):
                if payload is not None:
                    summary.write_text(payload)
                self.assertFalse(health.capacity_report_needs_refresh(info, self.now, summary))
                self.assertTrue(health.capacity_report_needs_refresh(info, self.now + timedelta(minutes=5), summary))


GIB = 1024**3
WEBHOOK = {'DIVA_ALERT_WEBHOOK_URL': 'https://discord.com/api/webhooks/123/fake'}


class CapacityViolationTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 12, 30, tzinfo=timezone.utc)
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.state_dir = Path(temporary.name)

    def capacity(self, previous, cleanup='blocked', free=40):
        report = {'status': 'success', 'checkedAt': self.now.isoformat(), 'requiredFreeBytes': 20 * GIB}
        if cleanup:
            report['qdrant'] = {'cleanup': {'status': cleanup}}
        disk = {'disk': {'availableBytes': free * GIB, 'totalBytes': 100 * GIB}}
        with patch.object(health, '_run_command', return_value=json.dumps(report)), \
                patch.object(health, 'capacity_report_needs_refresh', return_value=True):
            return health.operation_capacity(disk, previous, self.state_dir, self.now)

    def test_blocked_cleanup_is_reported_after_fourteen_days(self):
        info, violations = self.capacity({})
        since = info['cleanupBlockedSince']
        self.assertEqual((since, violations), (self.now.isoformat(), []))
        self.now += timedelta(days=14, minutes=-1)
        for status in (None, 'deferred'):
            info, violations = self.capacity({'capacity': info}, cleanup=status)
            self.assertEqual((info['cleanupBlockedSince'], violations), (since, []))
            self.assertIsNone(self.capacity({}, cleanup=status)[0]['cleanupBlockedSince'])
        self.now += timedelta(minutes=1)
        info, violations = self.capacity({'capacity': info})
        self.assertEqual([item['id'] for item in violations], ['maintenance:qdrant-cleanup'])
        for status in ('observing', 'empty'):
            cleared, violations = self.capacity({'capacity': info}, cleanup=status)
            self.assertEqual((cleared['cleanupBlockedSince'], violations), (None, []))
        self.assertEqual(self.capacity({'capacity': cleared})[0]['cleanupBlockedSince'], self.now.isoformat())

    def test_unusable_start_time_starts_the_count_again(self):
        for since in ('broken', 5, (self.now + timedelta(days=1)).isoformat()):
            info, violations = self.capacity({'capacity': {'cleanupBlockedSince': since}})
            self.assertEqual((info['cleanupBlockedSince'], violations), (self.now.isoformat(), []))

    def test_low_space_is_still_reported_at_once(self):
        _, violations = self.capacity({}, free=27)
        self.assertEqual([item['id'] for item in violations], ['capacity:operation-headroom'])

    def test_saved_forecast_incident_recovers_by_itself(self):
        stuck = ['capacity:forecast', 'maintenance:qdrant-cleanup']
        saved = {
            'checkedAt': (self.now - timedelta(minutes=1)).isoformat(), 'notificationSchemaVersion': 3,
            'critical': [{'id': item, 'message': 'old'} for item in stuck],
            'violations': [{'id': item, 'message': 'old'} for item in stuck],
            'consecutiveViolations': dict.fromkeys(stuck, 50000),
            'violationStartedAt': dict.fromkeys(stuck, '2026-11-20T05:55:17.746Z'),
            'incidentStartedAt': dict.fromkeys(stuck, '2026-11-20T05:55:17.746Z'),
            'notifiedCriticalIds': stuck, 'pendingIncidentIds': [], 'pendingRecoveryIds': [],
            'capacity': {'forecastAlert': {'active': True}},
        }
        response = MagicMock(status=200)
        response.__enter__.return_value = response
        response.read.return_value = b'{"id": "1000"}'
        with patch.dict(health.os.environ, WEBHOOK), \
                patch.object(health.urllib_request, 'urlopen', return_value=response) as send:
            for _ in range(30):
                capacity, violations = self.capacity(saved)
                snapshot = health.evaluate_runtime_snapshot({
                    'checkedAt': self.now.isoformat(), 'capacity': capacity, 'capacityViolations': violations,
                    'haproxy': [{'slot': slot, 'status': 'UP'} for slot in ('api_a', 'api_b')],
                }, saved)
                saved = health.apply_critical_notification(snapshot, saved, debounce=True, coalesce_public=True)
                self.now += timedelta(minutes=1)
        self.assertEqual((saved['status'], saved['critical'], saved['violations']), ('ok', [], []))
        for field in ('notifiedCriticalIds', 'pendingIncidentIds', 'pendingRecoveryIds'):
            self.assertEqual(saved[field], [])
        self.assertEqual(saved['incidentStartedAt'], {})
        self.assertNotIn('forecastAlert', saved['capacity'])
        self.assertLessEqual(send.call_count, 2)
        for call in send.call_args_list:
            self.assertNotIn('Confirmed incidents', json.loads(call.args[0].data)['content'])


if __name__ == '__main__':
    unittest.main()
