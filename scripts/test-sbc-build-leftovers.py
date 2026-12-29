from datetime import datetime, timedelta, timezone
import importlib.util
import json
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from sbc_operator_source import read_operator_source

SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parent
spec = importlib.util.spec_from_file_location('leftovers', SCRIPTS / 'prune-sbc-build-leftovers.py')
leftovers = importlib.util.module_from_spec(spec)
spec.loader.exec_module(leftovers)

NOW = datetime(2026, 12, 13, 6, 0, tzinfo=timezone.utc)
OLD = '2026-12-01T00:00:00.123456789Z'
NEW = '2026-12-12T15:00:00.5+09:00'


def image_id(n):
    return 'sha256:' + format(n, '064x')


def image(n, created=OLD, tags=None, label='web-build', parent=None):
    return {'Id': image_id(n), 'Created': created, 'RepoTags': tags or [], 'Size': 1000 * n,
            'Parent': image_id(parent) if parent else '',
            'Config': {'Labels': {leftovers.LABEL: label} if label else None}}


class FakeDocker:
    """A Docker image store where removing a leaf exposes its untagged parent."""

    def __init__(self, images, used=(), refuse=()):
        self.images = {item['Id']: item for item in images}
        self.used = set(used)
        self.refuse = set(refuse)
        self.calls = []
        self.cache_output = 'Deleted build cache objects:\nabc\n\nTotal:\t1.5GB\n'

    def children(self, identity):
        return [item for item in self.images.values() if item['Parent'] == identity]

    def __call__(self, *args, timeout=None):
        self.calls.append(args)
        if args[:2] == ('builder', 'prune'):
            if isinstance(self.cache_output, Exception):
                raise self.cache_output
            return self.cache_output
        if '-f' in args or '--force' in args:
            raise AssertionError('removal must never force')
        if args[:2] == ('image', 'ls'):
            self.listing = args
            return '\n'.join(i for i, item in self.images.items()
                             if not item['RepoTags'] and not self.children(i)
                             and (item['Config']['Labels'] or {}).get(leftovers.LABEL))
        if args[:4] == ('image', 'inspect', '--format', '{{json .RepoTags}}'):
            return json.dumps(self.images[args[4]]['RepoTags'])
        if args[:2] == ('image', 'inspect'):
            return json.dumps([self.images[i] for i in args[2:]])
        if args[:1] == ('ps',):
            return 'c1\n' if self.used else ''
        if args[:1] == ('inspect',):
            return json.dumps([{'Image': i} for i in self.used])
        if args[:2] == ('image', 'rm'):
            identity = args[2]
            if identity in self.refuse or identity in self.used or self.children(identity):
                raise subprocess.CalledProcessError(1, ['docker', *args])
            del self.images[identity]
            return f'Deleted: {identity}\n'
        raise AssertionError(f'unexpected docker call {args}')


def run_dir(root, name, status='completed', images=()):
    run = root / name
    run.mkdir()
    lines = [f'deployment.status={status}'] + [f'api_a.old_image={i}' for i in images]
    (run / 'state').write_text('\n'.join(lines) + '\n')
    return run


class CreatedTimeTests(unittest.TestCase):
    def test_docker_times_with_nanoseconds_and_offsets(self):
        self.assertEqual(leftovers.created_at(OLD), datetime(2026, 12, 1, 0, 0, 0, 123456, tzinfo=timezone.utc))
        self.assertEqual(leftovers.created_at(NEW), datetime(2026, 12, 12, 6, 0, 0, 500000, tzinfo=timezone.utc))
        self.assertEqual(leftovers.created_at('2026-12-13T04:00:00Z'), datetime(2026, 12, 13, 4, tzinfo=timezone.utc))
        for value in ['', '2026-12-13', '2026-12-13T04:00:00', None]:
            with self.assertRaises(ValueError):
                leftovers.created_at(value)


class PlanTests(unittest.TestCase):
    def test_only_old_untagged_unused_unnamed_diva_builds_are_eligible(self):
        images = [image(1), image(2, tags=['diva-player-web:local']), image(3, label=None),
                  image(4), image(5), image(6, created=NEW), image(7, created='yesterday'),
                  {**image(8), 'Id': 'not-an-id'}]
        rows = leftovers.plan(images, {image_id(4)}, {image_id(5)}, NOW)
        self.assertEqual([row['protectedReason'] for row in rows], [
            None, 'tagged', 'not-a-diva-build', 'used-by-container',
            'named-by-recent-or-unfinished-deployment', 'within-retention', 'unknown-age', 'unknown-identity'])
        self.assertEqual(leftovers.summary(rows)['eligibleBytes'], 1000)

    def test_retention_is_three_days(self):
        self.assertEqual(leftovers.RETENTION, timedelta(hours=72))
        edge = (NOW - timedelta(hours=72, seconds=-1)).isoformat()
        self.assertEqual(leftovers.plan([image(1, created=edge)], set(), set(), NOW)[0]['protectedReason'],
                         'within-retention')
        edge = (NOW - timedelta(hours=72, seconds=1)).isoformat()
        self.assertIsNone(leftovers.plan([image(1, created=edge)], set(), set(), NOW)[0]['protectedReason'])


class ProtectedImageTests(unittest.TestCase):
    def test_recent_finished_and_unfinished_runs_protect_named_images(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            run_dir(root, '20261213T043437Z-3', images=[image_id(3)])
            run_dir(root, '20261212T021423Z-2', images=[image_id(2)])
            run_dir(root, '20261211T013606Z-1', images=[image_id(1)])
            run_dir(root, '20261001T000000Z-9', status='failed', images=[image_id(9)])
            stateful = run_dir(root, 'stateful-20260903T103020Z-8', status='failed', images=[image_id(8)])
            # A newer finished stateful run must not use up the rolling runs' slots.
            run_dir(root, 'stateful-20261214T000000Z-5', images=[image_id(5)])
            unresolved = run_dir(root, '20261210T000000Z-7', images=[image_id(7)])
            (unresolved / 'daemon-mutation-unresolved').touch()
            (root / 'not-a-run').mkdir()
            protected = leftovers.protected_images(root)
            self.assertEqual(protected, {image_id(n) for n in (5, 3, 2, 9, 8, 7)})
            self.assertTrue(stateful.is_dir())

    def test_symlinked_state_stops_the_plan(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            run = root / '20261213T043437Z-3'
            run.mkdir()
            target = root / 'elsewhere'
            target.write_text('deployment.status=completed\n')
            try:
                (run / 'state').symlink_to(target)
            except OSError:
                self.skipTest('symlinks unavailable')
            with self.assertRaises(RuntimeError):
                leftovers.protected_images(root)


class RetireTests(unittest.TestCase):
    def test_removes_chains_in_passes_and_keeps_what_docker_refuses(self):
        fake = FakeDocker([
            image(1), image(2, parent=1), image(3, parent=2),   # an old stage chain
            image(4), image(5, parent=4, created=NEW),          # a recent leaf keeps its parent
            image(6),                                           # dockerd refuses it
            image(7, tags=['diva-player-api:local']), image(8, parent=7),
            image(9),                                           # used by a stopped container
        ], used={image_id(9)}, refuse={image_id(6)})
        with tempfile.TemporaryDirectory() as temp, patch.object(leftovers, 'docker', fake):
            root = Path(temp).resolve()
            receipt = leftovers.retire(root, now=lambda: NOW)
            stored = json.loads((root / 'build-leftover-retention.json').read_text())
        self.assertEqual({row['id'] for row in receipt['removed']}, {image_id(n) for n in (1, 2, 3, 8)})
        self.assertEqual(set(fake.images), {image_id(n) for n in (4, 5, 6, 7, 9)})
        self.assertEqual([row['protectedReason'] for row in receipt['skipped']], ['docker-refused-CalledProcessError'])
        self.assertEqual(receipt['passes'], 3)
        self.assertEqual(stored['status'], 'success')
        self.assertEqual(stored['removedBytes'], 1000 * (1 + 2 + 3 + 8))
        self.assertIn(('image', 'ls', '--quiet', '--no-trunc', '--filter', 'dangling=true',
                       '--filter', 'label=com.diva.player.build'), fake.calls)

    def test_image_tagged_before_removal_is_kept(self):
        fake = FakeDocker([image(1)])
        original = fake.__call__

        def tag_first(*args, **kwargs):
            if args[:4] == ('image', 'inspect', '--format', '{{json .RepoTags}}'):
                fake.images[args[4]]['RepoTags'] = ['diva-player-web:rollback-x']
            return original(*args, **kwargs)
        with tempfile.TemporaryDirectory() as temp, patch.object(leftovers, 'docker', tag_first):
            receipt = leftovers.retire(Path(temp).resolve(), now=lambda: NOW)
        self.assertEqual(receipt['removed'], [])
        self.assertEqual(receipt['skipped'][0]['protectedReason'], 'tagged-before-removal')
        self.assertIn(image_id(1), fake.images)

    def test_previous_release_named_by_the_last_rolling_is_kept(self):
        fake = FakeDocker([image(1), image(2)])
        with tempfile.TemporaryDirectory() as temp, patch.object(leftovers, 'docker', fake):
            root = Path(temp).resolve()
            run_dir(root, '20261213T043437Z-3', images=[image_id(1)])
            receipt = leftovers.retire(root, now=lambda: NOW)
        self.assertEqual([row['id'] for row in receipt['removed']], [image_id(2)])
        self.assertIn(image_id(1), fake.images)

    def test_build_cache_older_than_three_days_is_dropped_after_the_images(self):
        fake = FakeDocker([image(1)])
        with tempfile.TemporaryDirectory() as temp, patch.object(leftovers, 'docker', fake):
            root = Path(temp).resolve()
            receipt = leftovers.retire(root, now=lambda: NOW)
            stored = json.loads((root / 'build-leftover-retention.json').read_text())
        prune = ('builder', 'prune', '--force', '--filter', 'until=72h')
        self.assertEqual(fake.calls.count(prune), 1)
        self.assertGreater(fake.calls.index(prune), fake.calls.index(('image', 'rm', image_id(1))))
        self.assertEqual(receipt['buildCache'], {'status': 'pruned', 'reclaimed': '1.5GB'})
        self.assertEqual(stored['buildCache'], receipt['buildCache'])

    def test_classic_cli_total_line_is_read(self):
        fake = FakeDocker([])
        fake.cache_output = 'Deleted build cache objects:\nabc\n\nTotal reclaimed space: 12MB\n'
        with patch.object(leftovers, 'docker', fake):
            self.assertEqual(leftovers.prune_build_cache(), {'status': 'pruned', 'reclaimed': '12MB'})

    def test_build_cache_failure_is_deferred_and_the_images_still_count(self):
        fake = FakeDocker([image(1)])
        fake.cache_output = subprocess.TimeoutExpired(['docker', 'builder', 'prune'], 600)
        with tempfile.TemporaryDirectory() as temp, patch.object(leftovers, 'docker', fake):
            receipt = leftovers.retire(Path(temp).resolve(), now=lambda: NOW)
        self.assertEqual(receipt['status'], 'success')
        self.assertEqual(receipt['buildCache'], {'status': 'deferred-TimeoutExpired'})
        self.assertEqual([row['id'] for row in receipt['removed']], [image_id(1)])


class WiringTests(unittest.TestCase):
    def test_rolling_runs_retention_after_successful_recovery_before_scan_cache(self):
        source = read_operator_source(SCRIPTS / 'deploy-sbc-api-rolling.sh')
        hook = source[source.index('    if [ "$TEST_MODE" != "1" ] && [ "$recovery_result" -eq 0 ]'):]
        hook = hook[:hook.index('    exit "$original_exit_code"')]
        leftovers_call = hook.index('prune-sbc-build-leftovers.py" --apply')
        self.assertLess(leftovers_call, hook.index('prune-sbc-scan-cache.py" --apply'))
        self.assertIn('|| log "WARNING: build leftover retention deferred', hook)
        self.assertNotIn('--parent-lock', hook[leftovers_call:hook.index('prune-sbc-scan-cache.py')])

    def test_every_rolling_built_stage_carries_the_label(self):
        for name in ['Dockerfile.web', 'backend/api/Dockerfile', 'backend/api-gateway/Dockerfile']:
            lines = (ROOT / name).read_text(encoding='utf-8').splitlines()
            stages = [i for i, line in enumerate(lines) if re.match(r'FROM \S+@sha256:', line)]
            self.assertTrue(stages, name)
            for index in stages:
                following = next(line for line in lines[index + 1:] if not line.startswith('#'))
                self.assertRegex(following, r'^LABEL com\.diva\.player\.build="[a-z-]+"$', name)

    def test_stateful_images_are_not_labelled(self):
        for name in ['backend/qdrant/Dockerfile', 'backend/database/Dockerfile.pgvector',
                     'backend/database/Dockerfile.migrate']:
            self.assertNotIn(leftovers.LABEL, (ROOT / name).read_text(encoding='utf-8'), name)


if __name__ == '__main__':
    unittest.main()
