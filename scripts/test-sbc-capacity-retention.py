from datetime import datetime, timedelta, timezone
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from sbc_operator_source import read_operator_source


def module(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


cache = module('cache', 'prune-sbc-scan-cache.py')
health = module('health', 'collect-sbc-runtime-health.py')


class CacheRetentionTests(unittest.TestCase):
    def test_terminal_and_live_reference_protection(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            for i in range(1, 5):
                run = root / f'2026100{i}T010203Z-{i}'
                p = run / 'image-scan/trivy-cache'
                p.mkdir(parents=True)
                (p / 'database.db').write_bytes(b'data')
                (run / 'state').write_text('deployment.status=completed\n')
            protected = root / '20261001T010203Z-1'
            result = cache.plan(root, [str(protected)])
            by_run = {x['run']: x for x in result['caches']}
            self.assertIsNotNone(by_run[protected.name]['protectedReason'])
            for other in ('20261002T010203Z-2', '20261003T010203Z-3', '20261004T010203Z-4'):
                self.assertIsNone(by_run[other]['protectedReason'])

    def test_failed_and_unresolved_runs_are_preserved(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            run = root / '20261001T010203Z-1'
            p = run / 'trivy-cache'
            p.mkdir(parents=True)
            (run / 'state').write_text('deployment.status=failed\n')
            self.assertEqual(cache.plan(root, [])['caches'][0]['protectedReason'], 'nonterminal-or-unresolved')
            (run / 'state').write_text('deployment.status=completed\n')
            (run / 'daemon-mutation-unresolved').touch()
            self.assertEqual(cache.plan(root, [])['caches'][0]['protectedReason'], 'nonterminal-or-unresolved')

    def test_symlink_cache_is_never_selected(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            run = root / '20261001T010203Z-1'
            run.mkdir()
            (run / 'state').write_text('deployment.status=completed\n')
            outside = root / 'unmanaged'
            outside.mkdir()
            try:
                (run / 'trivy-cache').symlink_to(outside, target_is_directory=True)
            except OSError:
                self.skipTest('symlinks unavailable')
            self.assertEqual(cache.plan(root, [])['caches'][0]['protectedReason'], 'unsafe-path')

    def test_failed_run_requires_every_final_release(self):
        releases = {
            'backend_env.private_cleanup': 'durable-exact-inode-unlink',
            'backend_env.private_runtime_cleanup': 'durable-tmpfs-dirfd-release',
            'deployment.journal_cleanup': 'durable-exact-inode-release',
            'deployment.lock_cleanup': 'durable-exact-inode-release',
        }
        with tempfile.TemporaryDirectory() as temp:
            run = Path(temp)
            state = run / 'state'
            def write(values):
                state.write_text('deployment.status=failed\n' + ''.join(f'{k}={v}\n' for k, v in values.items()))
            for missing in releases:
                write({k: v for k, v in releases.items() if k != missing})
                self.assertFalse(cache.terminal(run))
            write(releases)
            self.assertTrue(cache.terminal(run))
            with state.open('a') as stream:
                stream.write('deployment.lock_cleanup=failed\n')
            self.assertFalse(cache.terminal(run))

    def test_reconciled_marker_requires_matching_receipt(self):
        with tempfile.TemporaryDirectory() as temp:
            run = Path(temp) / '20261001T232943Z-167409'
            run.mkdir()
            (run / 'daemon-mutation-unresolved.reconciled').touch()
            receipt = run / 'gateway-validation-manual-reconciliation.json'
            self.assertTrue(cache.unresolved(run))
            data = {'runId': run.name, 'status': 'verified-terminal-before-migration-no-live-replacement',
                    'canonicalImages': 'exact-prestate-restored'}
            receipt.write_text(json.dumps(data))
            self.assertFalse(cache.unresolved(run))
            receipt.write_text(json.dumps({**data, 'runId': 'wrong'}))
            self.assertTrue(cache.unresolved(run))
            receipt.write_text(json.dumps(data))
            (run / 'another-unresolved').touch()
            self.assertTrue(cache.unresolved(run))

    def test_clean_failed_caches_are_all_released(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            for i in range(1, 8):
                run = root / f'2026100{i}T010203Z-{i}'
                (run / 'trivy-cache').mkdir(parents=True)
                (run / 'state').write_text('deployment.status=failed\n'
                    'backend_env.private_cleanup=durable-exact-inode-unlink\n'
                    'backend_env.private_runtime_cleanup=durable-tmpfs-dirfd-release\n'
                    'deployment.journal_cleanup=durable-exact-inode-release\n'
                    'deployment.lock_cleanup=durable-exact-inode-release\n')
            rows = cache.plan(root, [])['caches']
            self.assertEqual([row['protectedReason'] for row in rows], [None] * 7)

    def test_failure_retention_hook_requires_successful_recovery(self):
        source = read_operator_source(Path(__file__).with_name('deploy-sbc-api-rolling.sh'))
        hook = source[source.index('    if [ "$TEST_MODE" != "1" ] && [ "$recovery_result" -eq 0 ]'):]
        hook = hook[:hook.index('    exit "$original_exit_code"')]
        self.assertIn('"$SOURCE_SNAPSHOT_CAPTURED" = "true"', hook)
        self.assertIn('prune-sbc-scan-cache.py" --apply', hook)
        self.assertNotIn('"$original_exit_code" -eq 0', hook)

    def test_only_mounts_processes_and_controls_are_references(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            (root / 'rolling-deployment-active').write_text('control-reference')
            proc = root / 'proc'
            ended = 2
            for pid, line in ((os.getpid(), b'own-command'), (1, b'other\x00command'), (ended, b'')):
                (proc / str(pid)).mkdir(parents=True)
                (proc / str(pid) / 'cmdline').write_bytes(line)
            read_bytes = Path.read_bytes

            def read_unless_ended(path):
                if path.parent.name == str(ended):
                    raise ProcessLookupError
                return read_bytes(path)
            container = {'Image': 'sha256:' + 'a' * 64, 'Mounts': [{'Source': '/source', 'Destination': '/destination'}],
                         'Config': {'Labels': {'com.docker.compose.project.config_files': '/compose-label'}}}
            with patch.object(subprocess, 'check_output', side_effect=['container\n', json.dumps([container])]), \
                    patch.object(Path, 'read_bytes', read_unless_ended), \
                    patch.object(cache, 'Path', side_effect=lambda value: proc if value == '/proc' else Path(value)):
                self.assertEqual(cache.live_references(root),
                                 ['control-reference', '/source', '/destination', 'other command'])

    def test_cache_of_the_run_in_progress_is_kept_until_it_completes(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            run = root / '20261001T010203Z-1'
            (run / 'image-scan/trivy-cache').mkdir(parents=True)
            for status in ('preflight', 'building', 'migrating', 'rolling-api', 'verified'):
                with (run / 'state').open('a') as stream:
                    stream.write(f'deployment.status={status}\n')
                self.assertEqual(cache.plan(root, [])['caches'][0]['protectedReason'], 'nonterminal-or-unresolved')
            with (run / 'state').open('a') as stream:
                stream.write('deployment.status=completed\n')
            self.assertIsNone(cache.plan(root, [])['caches'][0]['protectedReason'])


class CapacityMonitoringTests(unittest.TestCase):
    def test_build_preserves_backup_and_build_reserves(self):
        gib = 1024**3
        result = cache.build_capacity_budget(25 * gib, 32 * gib, [gib])
        self.assertEqual(result['status'], 'blocked')
        self.assertEqual(result['requiredFreeBytes'], 33 * gib)
        self.assertEqual(cache.build_capacity_budget(25 * gib, 33 * gib, [gib])['status'], 'success')
        self.assertEqual(cache.build_capacity_budget(25 * gib, 50 * gib, [5 * gib])['buildAllowanceBytes'], 10 * gib)
        for invalid in [-1, 0, None, True]:
            with self.assertRaises(RuntimeError):
                cache.build_capacity_budget(invalid, 50 * gib, [])
        source = read_operator_source(Path(__file__).with_name('deploy-sbc-api-rolling.sh'))
        self.assertIn('--check-build-capacity --parent-lock', source)
        self.assertIn('fail "Build capacity preflight failed;', source)

    def info(self, now):
        return {'status': 'success', 'checkedAt': now.isoformat(), 'requiredFreeBytes': 20 * 1024**3,
                'managedTransientBytes': 5 * 1024**3}

    def disk(self, free):
        return {'disk': {'availableBytes': free, 'totalBytes': 100 * 1024**3}}

    def test_margin_and_unknown_forecast(self):
        with tempfile.TemporaryDirectory() as temp:
            now = datetime.now(timezone.utc)
            info, violations = health.operation_capacity(self.disk(25 * 1024**3), {'capacity': self.info(now)}, Path(temp), now)
            self.assertEqual(info['forecastStatus'], 'insufficient-samples')
            self.assertEqual(violations[0]['id'], 'capacity:operation-headroom')
            snap = health.evaluate_runtime_snapshot({'capacityViolations': violations}, {})
            self.assertTrue(any(x['id'] == 'capacity:operation-headroom' for x in snap['violations']))

    def test_seven_completed_days_growth_and_cleanup_segment(self):
        with tempfile.TemporaryDirectory() as temp:
            start = datetime(2026, 10, 1, tzinfo=timezone.utc)
            for i in range(8):
                now = start + timedelta(days=i)
                info, violations = health.operation_capacity(self.disk((45 - i) * 1024**3), {'capacity': self.info(now)}, Path(temp), now)
            self.assertEqual(info['forecastStatus'], 'growing')
            self.assertAlmostEqual(info['estimatedDailyGrowthBytes'], 1024**3)
            self.assertLess(info['daysUntilReserveExhaustion'], 30)
            self.assertEqual(violations, [])
            info, _ = health.operation_capacity(self.disk(70 * 1024**3), {'capacity': self.info(now)}, Path(temp), now)
            self.assertEqual(info['growthSampleCount'], 0)
            self.assertEqual(info['retainedDayCount'], 8)
            self.assertEqual(info['forecastBaselineReason'], 'physical-cleanup')
            saved = json.loads((Path(temp) / 'capacity_daily_samples.json').read_text())
            self.assertEqual(saved['schemaVersion'], 2)
            self.assertEqual(len(saved['samples']), 8)
            self.assertEqual(saved['samples'][0]['durableUsedBytes'], 50 * 1024**3)
            self.assertEqual(saved['baselineChanges'][0]['previousDurableUsedBytes'], 57 * 1024**3)
            self.assertEqual(saved['baselineChanges'][0]['durableUsedBytes'], 25 * 1024**3)

    def test_capacity_collection_failure_is_unknown(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(health, '_run_command', side_effect=RuntimeError('offline')):
            info, _ = health.operation_capacity(self.disk(40 * 1024**3), {}, Path(temp), datetime.now(timezone.utc))
            self.assertEqual(info['forecastStatus'], 'unknown')

    def test_cleanup_clears_cached_growth_and_exhaustion(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp)
            start = datetime(2026, 10, 1, tzinfo=timezone.utc)
            for i in range(8):
                now = start + timedelta(days=i)
                info, _ = health.operation_capacity(self.disk((45 - i) * 1024**3), {'capacity': self.info(now)}, state, now)
            self.assertIsNotNone(info['daysUntilReserveExhaustion'])
            updated, _ = health.operation_capacity(self.disk(70 * 1024**3), {'capacity': info}, state, now)
            self.assertEqual(updated['growthSampleCount'], 0)
            self.assertEqual(updated['forecastStatus'], 'insufficient-samples')
            for key in ['estimatedDailyGrowthBytes', 'daysUntilReserveExhaustion', 'estimatedExhaustionAt']:
                self.assertIsNone(updated[key])
            self.assertIsNotNone(info['estimatedDailyGrowthBytes'])

    def test_no_growth_clears_previous_exhaustion(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp)
            start = datetime(2026, 10, 1, tzinfo=timezone.utc)
            for i in range(8):
                now = start + timedelta(days=i)
                health.operation_capacity(self.disk(45 * 1024**3), {'capacity': self.info(now)}, state, now)
            previous = self.info(now)
            previous.update({'daysUntilReserveExhaustion': 2, 'estimatedExhaustionAt': 'old'})
            info, _ = health.operation_capacity(self.disk(45 * 1024**3), {'capacity': previous}, state, now)
            self.assertEqual(info['forecastStatus'], 'no-positive-growth')
            self.assertEqual(info['estimatedDailyGrowthBytes'], 0)
            self.assertIsNone(info['daysUntilReserveExhaustion'])
            self.assertIsNone(info['estimatedExhaustionAt'])

    def test_invalid_duplicate_and_future_samples_do_not_break_collection(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp)
            now = datetime(2026, 10, 8, tzinfo=timezone.utc)
            rows = [{'date': f'2026-10-{i:02d}', 'totalBytes': 100 * 1024**3,
                     'durableUsedBytes': (50 + i) * 1024**3} for i in range(1, 8)]
            rows += [rows[0], None, {}, {'date': 'invalid'},
                     {**rows[0], 'date': '2026-10-09'},
                     {**rows[0], 'date': '2026-10-02', 'durableUsedBytes': True},
                     {**rows[0], 'date': '2026-10-03', 'totalBytes': 1}]
            (state / 'capacity_daily_samples.json').write_text(json.dumps({'samples': list(reversed(rows))}))
            info, _ = health.operation_capacity(self.disk(37 * 1024**3), {'capacity': self.info(now)}, state, now)
            self.assertEqual(info['growthSampleCount'], 7)
            self.assertEqual(info['estimatedDailyGrowthBytes'], 1024**3)
            saved = json.loads((state / 'capacity_daily_samples.json').read_text())['samples']
            self.assertEqual([row['date'] for row in saved], [f'2026-10-{i:02d}' for i in range(1, 9)])

    def test_repeated_temporary_allocations_do_not_erase_or_split_history(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp)
            start = datetime(2026, 10, 1, tzinfo=timezone.utc)
            for i in range(8):
                now = start + timedelta(days=i)
                health.operation_capacity(self.disk((45 - i) * 1024**3), {'capacity': self.info(now)}, state, now)
                for minute in range(1, 5):
                    moment = now + timedelta(minutes=minute)
                    free = (42 - i if minute % 2 else 45 - i) * 1024**3
                    info, _ = health.operation_capacity(self.disk(free), {'capacity': self.info(moment)}, state, moment)
            self.assertEqual(info['growthSampleCount'], 7)
            self.assertEqual(info['estimatedDailyGrowthBytes'], 1024**3)
            saved = json.loads((state / 'capacity_daily_samples.json').read_text())
            self.assertEqual(len(saved['samples']), 8)
            self.assertEqual(saved['baselineChanges'], [])
            self.assertEqual(saved['samples'][-1]['durableUsedBytes'], 57 * 1024**3)
            self.assertEqual(saved['samples'][-1]['maximumDurableUsedBytes'], 60 * 1024**3)
            self.assertEqual(saved['samples'][-1]['observationCount'], 5)

    def test_current_jst_day_is_provisional_and_does_not_change_forecast(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp)
            start = datetime(2026, 10, 1, tzinfo=timezone.utc)
            for i in range(7):
                now = start + timedelta(days=i)
                info, _ = health.operation_capacity(self.disk((45 - i) * 1024**3), {'capacity': self.info(now)}, state, now)
            self.assertEqual(info['growthSampleCount'], 6)
            self.assertEqual(info['forecastStatus'], 'insufficient-samples')
            # 15:00 UTC is midnight on the following JST day.
            now += timedelta(hours=15)
            info, _ = health.operation_capacity(self.disk(30 * 1024**3), {'capacity': self.info(now)}, state, now)
            self.assertEqual(info['provisionalDay'], '2026-10-08')
            self.assertEqual(info['growthSampleCount'], 7)
            self.assertEqual(info['estimatedDailyGrowthBytes'], 1024**3)

    def test_first_observation_of_day_can_be_a_temporary_peak(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp)
            start = datetime(2026, 10, 1, tzinfo=timezone.utc)
            for i in range(8):
                now = start + timedelta(days=i)
                health.operation_capacity(self.disk((42 - i) * 1024**3), {'capacity': self.info(now)}, state, now)
                now += timedelta(minutes=1)
                info, _ = health.operation_capacity(self.disk((45 - i) * 1024**3), {'capacity': self.info(now)}, state, now)
            self.assertEqual(info['growthSampleCount'], 7)
            self.assertEqual(info['estimatedDailyGrowthBytes'], 1024**3)
            saved = json.loads((state / 'capacity_daily_samples.json').read_text())
            # Only the very first day lacks any preceding baseline to compare.
            self.assertEqual(len(saved['baselineChanges']), 1)
            self.assertEqual(saved['baselineChanges'][0]['date'], '2026-10-01')

    def test_growth_after_cleanup_uses_only_new_segment_without_losing_old_days(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp)
            start = datetime(2026, 10, 1, tzinfo=timezone.utc)
            for i in range(8):
                now = start + timedelta(days=i)
                health.operation_capacity(self.disk((45 - i) * 1024**3), {'capacity': self.info(now)}, state, now)
            for i in range(8):
                now = start + timedelta(days=7 + i, minutes=1)
                info, _ = health.operation_capacity(self.disk((70 - i) * 1024**3), {'capacity': self.info(now)}, state, now)
            self.assertEqual(info['forecastBaselineDate'], '2026-10-08')
            self.assertEqual(info['growthSampleCount'], 7)
            self.assertEqual(info['retainedDayCount'], 15)
            self.assertEqual(info['estimatedDailyGrowthBytes'], 1024**3)
            saved = json.loads((state / 'capacity_daily_samples.json').read_text())
            self.assertEqual(len(saved['baselineChanges']), 1)

    def test_storage_resize_keeps_previous_capacity_and_starts_new_segment(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp)
            now = datetime(2026, 10, 1, tzinfo=timezone.utc)
            health.operation_capacity(self.disk(40 * 1024**3), {'capacity': self.info(now)}, state, now)
            now += timedelta(days=1)
            disk = {'disk': {'availableBytes': 60 * 1024**3, 'totalBytes': 120 * 1024**3}}
            info, _ = health.operation_capacity(disk, {'capacity': self.info(now)}, state, now)
            self.assertEqual(info['retainedDayCount'], 2)
            self.assertEqual(info['growthSampleCount'], 0)
            self.assertEqual(info['forecastBaselineReason'], 'storage-resize')
            saved = json.loads((state / 'capacity_daily_samples.json').read_text())
            self.assertEqual([r['totalBytes'] for r in saved['samples']], [100 * 1024**3, 120 * 1024**3])

    def test_history_is_bounded_to_thirty_days(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp)
            start = datetime(2026, 9, 1, tzinfo=timezone.utc)
            for i in range(40):
                now = start + timedelta(days=i)
                info, _ = health.operation_capacity(self.disk(45 * 1024**3), {'capacity': self.info(now)}, state, now)
            self.assertEqual(info['retainedDayCount'], 30)
            self.assertEqual(info['growthSampleCount'], 29)
            saved = json.loads((state / 'capacity_daily_samples.json').read_text())
            self.assertEqual(saved['samples'][0]['date'], '2026-09-11')

    def test_invalid_baseline_changes_are_not_used(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp)
            now = datetime(2026, 10, 8, tzinfo=timezone.utc)
            invalid = [None, {}, {'checkedAt': 'bad'}, {'checkedAt': now.replace(tzinfo=None).isoformat()},
                       {'checkedAt': (now + timedelta(days=1)).isoformat()}]
            (state / 'capacity_daily_samples.json').write_text(json.dumps({'baselineChanges': invalid}))
            health.operation_capacity(self.disk(40 * 1024**3), {'capacity': self.info(now)}, state, now)
            self.assertEqual(json.loads((state / 'capacity_daily_samples.json').read_text())['baselineChanges'], [])

    def test_invalid_disk_does_not_record_or_keep_forecast(self):
        with tempfile.TemporaryDirectory() as temp:
            now = datetime(2026, 10, 7, tzinfo=timezone.utc)
            previous = self.info(now)
            previous['estimatedDailyGrowthBytes'] = 123
            for disk in [self.disk(True), self.disk(101 * 1024**3), {'disk': {'availableBytes': 1}}]:
                info, _ = health.operation_capacity(disk, {'capacity': previous}, Path(temp), now)
                self.assertEqual(info['forecastStatus'], 'unknown')
                self.assertIsNone(info['estimatedDailyGrowthBytes'])
            self.assertFalse((Path(temp) / 'capacity_daily_samples.json').exists())

    def test_naive_or_future_report_timestamp_is_refreshed(self):
        with tempfile.TemporaryDirectory() as temp:
            now = datetime(2026, 10, 7, tzinfo=timezone.utc)
            for checked in ['2026-10-07T00:00:00', (now + timedelta(days=1)).isoformat()]:
                previous = self.info(now)
                previous['checkedAt'] = checked
                with patch.object(health, '_run_command', return_value=json.dumps(self.info(now))) as run:
                    info, _ = health.operation_capacity(self.disk(40 * 1024**3), {'capacity': previous}, Path(temp), now)
                run.assert_called_once()
                self.assertEqual(info['forecastStatus'], 'insufficient-samples')


if __name__ == '__main__':
    unittest.main()
