"""Checks for scripts/sbc-stateful/qdrant-refresh.py and qdrant-build-stage.py.

The cases of the 2026-12-10 run (test-qdrant-refresh-6fed27e.py, pattern of the 2026-12-09 e199ffe operator
tests) run against the plan of that run. The plan cases check the inputs that replaced its constants.
"""
import copy
import gzip
import hashlib
import importlib.util
import json
import os
import pathlib
import tempfile
import types
import unittest
from unittest.mock import patch

SCRIPTS = pathlib.Path(__file__).resolve().parent


def load_module(name, source):
    module_spec = importlib.util.spec_from_file_location(name, source)
    module = importlib.util.module_from_spec(module_spec)
    module_spec.loader.exec_module(module)
    return module


path = pathlib.Path(os.environ.get('DIVA_OPERATOR_TEST_SOURCE', SCRIPTS / 'sbc-stateful/qdrant-refresh.py'))
m = load_module('qrefresh', path)
build = load_module('qdrant_build_stage', SCRIPTS / 'sbc-stateful/qdrant-build-stage.py')

OLD_LIBC = 'libc6\tglibc\t2.41-12+deb13u3\t2.41-12+deb13u3\tarm64'
NEW_LIBC = 'libc6\tglibc\t2.41-12+deb13u6\t2.41-12+deb13u6\tarm64'
# The values of the 2026-12-10 run (qdrant-refresh-20261209-6fed27e).
PLAN = {
    'kind': 'qdrant-refresh',
    'commit': '6fed27e606fdf56eddd1dd1d081a907522d6c892',
    'date': '20261209',
    'ciRun': 48300520468,
    'ciEvidence': '/home/orangepi/.local/state/diva-player/qdrant-refresh-20261209-tools/ci-approved.json',
    'candidate': 'sha256:87b953dac620bca8ac229fad149b4dab7a4c736d47d99d19d3e7d68bf1455957',
    'production': 'sha256:76611679283a212bf8bfa6f40bb49caf7b8116382b5677abb8ccc46636b2ff46',
    'dockerfileSha256': 'd332456de49df3188acb98412ff75ffbff516748781c3a5e01afecea76004cf9',
    'packageCount': 7,
    'packageChanges': [[OLD_LIBC, NEW_LIBC]],
}
PLAN_BYTES = (json.dumps(PLAN, indent=2) + '\n').encode()
BUILD_PLAN = {
    'kind': 'qdrant-build-stage',
    'commit': PLAN['commit'],
    'date': '20261209',
    'production': PLAN['production'],
    'dockerfileSha256': PLAN['dockerfileSha256'],
    'packageCount': 7,
    'packageChanges': [[OLD_LIBC, NEW_LIBC]],
    'audit': {'busyboxBinarySha256': 'b6989432104031b25ad2633660a3b2f3f6db6caf46944b215df437e470823194',
              'contractSha256': 'bc13751c605c7a51cd697aa92d25a703e78fdc20a08e8ee4ba2561998c2fe626',
              'contractHelperSha256': 'c41c01c8478a8cfefe8b14045e6a36d7bf5d6db69e1c4968390277bfa8992531'},
}
m.configure(m.read_plan(PLAN_BYTES))
build.configure(build.read_plan(json.dumps(BUILD_PLAN).encode()))


def plan_bytes(base=PLAN, **changes):
    value = copy.deepcopy(base)
    value.update(changes)
    return json.dumps(value).encode()

BASE = {'com.diva.qdrant.base-digest': 'sha256:a0e0', 'com.diva.qdrant.base-reference': 'qdrant/qdrant@sha256:a0e0',
        'com.diva.qdrant.runtime-contract': 'rootless-readonly-scratch-v3'}
CONFIG = {'User': '1000:1000', 'Entrypoint': ['/qdrant/qdrant'], 'Cmd': ['--config-path', '/qdrant/config/production.yaml'],
          'WorkingDir': '/qdrant', 'Env': ['PATH=/usr/bin', 'QDRANT__TELEMETRY_DISABLED=true']}


def arm(labels=None, **config):
    value = {**copy.deepcopy(CONFIG), 'Labels': {**BASE, **(labels or {})}, **config}
    return {'Config': value, 'Os': 'linux', 'Architecture': 'arm64'}


def candidate(**labels):
    return arm({'com.diva.qdrant.dockerfile-sha256': m.DOCKERFILE_SHA, 'org.opencontainers.image.revision': m.REV,
                'com.diva.qdrant.build-timestamp': 'new', **labels})


class PayloadTests(unittest.TestCase):
    def setUp(self):
        self.old = {'Id': 'a' * 64, 'Image': m.OLD,
                    'Config': {'Image': 'diva-player-qdrant:v1.19.0-hardened-r1', 'Hostname': 'a' * 12, 'Domainname': '',
                               'Env': ['QDRANT__TELEMETRY_DISABLED=true'], 'User': '1000:1000',
                               'Labels': {'com.docker.compose.service': 'qdrant', 'com.docker.compose.image': m.OLD,
                                          'com.diva.qdrant.dockerfile-sha256': 'old', 'com.diva.qdrant.build-timestamp': 'old'}},
                    'HostConfig': {'Binds': ['diva_qdrant_v119:/qdrant/storage:rw'], 'Memory': 8589934592, 'CapDrop': ['ALL'],
                                   'ReadonlyRootfs': True, 'Tmpfs': {'/tmp': 'rw,noexec'},
                                   'PortBindings': {'6333/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '6333'}]},
                                   'RestartPolicy': {'Name': 'unless-stopped', 'MaximumRetryCount': 0}},
                    'NetworkSettings': {'Networks': {'backend_default': {'Aliases': ['vocadb_qdrant', 'qdrant'],
                                                                         'IPAddress': '172.18.0.2'}}},
                    'State': {'StartedAt': 'before'}}
        self.labels = {'com.diva.qdrant.dockerfile-sha256': m.DOCKERFILE_SHA, 'com.diva.qdrant.build-timestamp': 'new',
                       'org.opencontainers.image.revision': m.REV}

    def test_volume_ports_resources_and_environment_preserved(self):
        new = m.payload(self.old, m.CANDIDATE, self.labels)
        self.assertEqual(new['HostConfig'], self.old['HostConfig'])
        self.assertEqual(new['Env'], self.old['Config']['Env'])
        self.assertEqual(new['User'], '1000:1000')

    def test_original_not_mutated(self):
        original = copy.deepcopy(self.old)
        m.payload(self.old, m.CANDIDATE, self.labels)
        self.assertEqual(self.old, original)

    def test_only_identity_and_image_labels_change(self):
        new = m.payload(self.old, m.CANDIDATE, self.labels)
        self.assertEqual(new['Image'], m.CANDIDATE)
        self.assertEqual(new['Hostname'], '')
        self.assertEqual(new['Labels'], {'com.docker.compose.service': 'qdrant', 'com.docker.compose.image': m.CANDIDATE,
                                         **self.labels})

    def test_dynamic_address_is_not_pinned(self):
        new = m.payload(self.old, m.CANDIDATE)
        self.assertEqual(new['NetworkingConfig'], {'EndpointsConfig': {'backend_default': {
            'Aliases': ['vocadb_qdrant', 'qdrant']}}})

    def test_static_address_is_kept_static(self):
        self.old['NetworkSettings']['Networks']['backend_default']['IPAMConfig'] = {'IPv4Address': '172.18.0.2'}
        new = m.payload(self.old, m.CANDIDATE)
        self.assertEqual(new['NetworkingConfig']['EndpointsConfig']['backend_default']['IPAMConfig'],
                         {'IPv4Address': '172.18.0.2'})

    def test_container_id_alias_is_dropped(self):
        self.old['NetworkSettings']['Networks']['backend_default']['Aliases'].append('a' * 12)
        new = m.payload(self.old, m.CANDIDATE)
        self.assertNotIn('a' * 12, new['NetworkingConfig']['EndpointsConfig']['backend_default']['Aliases'])


class CompatibilityTests(unittest.TestCase):
    def test_same_version_candidate_is_compatible(self):
        m.compatible(arm(), candidate())

    def test_reject_base_digest_change(self):
        with self.assertRaises(RuntimeError):
            m.compatible(arm(), candidate(**{'com.diva.qdrant.base-digest': 'sha256:other'}))

    def test_reject_runtime_contract_change(self):
        with self.assertRaises(RuntimeError):
            m.compatible(arm(), candidate(**{'com.diva.qdrant.runtime-contract': 'other'}))

    def test_reject_unlabelled_production_base(self):
        old = arm()
        del old['Config']['Labels']['com.diva.qdrant.base-digest']
        new = candidate()
        del new['Config']['Labels']['com.diva.qdrant.base-digest']
        with self.assertRaises(RuntimeError):
            m.compatible(old, new)

    def test_reject_other_dockerfile_or_revision(self):
        for labels in ({'com.diva.qdrant.dockerfile-sha256': '0' * 64}, {'org.opencontainers.image.revision': '0' * 40}):
            with self.subTest(labels=labels), self.assertRaises(RuntimeError):
                m.compatible(arm(), candidate(**labels))

    def test_reject_runtime_default_changes(self):
        for key, value in (('Env', ['PATH=/usr/bin']), ('Cmd', ['--other']), ('Entrypoint', ['/bin/sh']),
                           ('WorkingDir', '/'), ('Volumes', {'/qdrant/storage': {}})):
            new = candidate()
            new['Config'][key] = value
            with self.subTest(key=key), self.assertRaises(RuntimeError):
                m.compatible(arm(), new)

    def test_reject_root_user_even_if_old_matches(self):
        old, new = arm(User='0'), candidate()
        new['Config']['User'] = '0'
        with self.assertRaises(RuntimeError):
            m.compatible(old, new)

    def test_reject_architecture(self):
        new = candidate()
        new['Architecture'] = 'amd64'
        with self.assertRaises(RuntimeError):
            m.compatible(arm(), new)


class EvidenceTests(unittest.TestCase):
    rows = ['base-files\tbase-files\t13.8+deb13u6\t13.8+deb13u6\tarm64', 'ca-certificates\tca-certificates\t20250419\t20250419\tall',
            OLD_LIBC, 'libgcc-s1\tgcc-14\t14.2.0-19\t14.2.0-19\tarm64', 'liblzma5\txz-utils\t5.8.1-1+deb13u1\t5.8.1-1+deb13u1\tarm64',
            'libunwind8\tlibunwind\t1.8.1-0.1\t1.8.1-0.1\tarm64', 'tzdata\ttzdata\t2026b-0+deb13u1\t2026b-0+deb13u1\tall']

    def files(self, rows):
        value = {name: ('hash-' + name).encode() for name in m.SAME_EVIDENCE}
        value['runtime-packages.tsv'] = ('\n'.join(rows) + '\n').encode()
        return value

    def new_rows(self):
        return [NEW_LIBC if row == OLD_LIBC else row for row in self.rows]

    def test_only_libc_row_changes(self):
        self.assertEqual(m.compare_evidence(self.files(self.rows), self.files(self.new_rows())), self.new_rows())

    def test_reject_other_package_change(self):
        rows = self.new_rows()
        rows[-1] = 'tzdata\ttzdata\t2026c-0+deb13u1\t2026c-0+deb13u1\tall'
        with self.assertRaises(RuntimeError):
            m.compare_evidence(self.files(self.rows), self.files(rows))

    def test_reject_unchanged_libc(self):
        with self.assertRaises(RuntimeError):
            m.compare_evidence(self.files(self.rows), self.files(self.rows))

    def test_reject_added_package(self):
        with self.assertRaises(RuntimeError):
            m.compare_evidence(self.files(self.rows), self.files(self.new_rows() + ['libssl3t64\topenssl\t3.5.9\t3.5.9\tarm64']))

    def test_reject_binary_or_config_change(self):
        for name in ('qdrant-binary.sha256', 'qdrant-config-tree.sha256', 'application-files.sha256'):
            new = self.files(self.new_rows())
            new[name] = b'other'
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                m.compare_evidence(self.files(self.rows), new)

    def test_reject_evidence_file_set_change(self):
        new = self.files(self.new_rows())
        new['extra.txt'] = b'x'
        with self.assertRaises(RuntimeError):
            m.compare_evidence(self.files(self.rows), new)

    def test_reject_unexpected_production_inventory(self):
        with self.assertRaises(RuntimeError):
            m.compare_evidence(self.files(self.rows[:-1]), self.files(self.new_rows()[:-1]))


class ContractTests(unittest.TestCase):
    keys = ['schema', 'status', 'run', 'qdrant_stable_tag', 'qdrant_image_id', 'qdrant_source_commit', 'qdrant_dockerfile_sha256',
            'postgres_image_reference', 'postgres_image_id', 'postgres_migrate_image_reference', 'postgres_migrate_image_id',
            'qdrant_image_scan_receipt_sha256', 'qdrant_audit_image_scan_receipt_sha256', 'postgres_image_scan_receipt_sha256',
            'postgres_migrate_image_scan_receipt_sha256', 'postgres_dockerfile_sha256', 'postgres_schema_sha256',
            'postgres_source_bundle_sha256', 'postgres_migrate_dockerfile_sha256', 'stateful_compose_projection_sha256',
            'promotion_manifest_sha256', 'player_commit', 'pipeline_commit']

    def setUp(self):
        self.fields = {key: 'old-' + key for key in self.keys}
        self.prepared = {'image': m.CANDIDATE, 'receipt': 'r-qdrant'}

    def test_order_and_unrelated_fields_are_preserved(self):
        result = m.updated_contract(self.fields, self.prepared, 'promotion')
        self.assertEqual(list(result), self.keys)
        changed = {k for k in self.keys if result[k] != self.fields[k]}
        self.assertEqual(changed, set(m.CONTRACT_UPDATES))
        self.assertEqual(result['qdrant_image_id'], m.CANDIDATE)
        self.assertEqual(result['qdrant_source_commit'], m.REV)
        self.assertEqual(result['player_commit'], m.REV)
        self.assertEqual(result['qdrant_dockerfile_sha256'], m.DOCKERFILE_SHA)
        self.assertEqual(result['qdrant_audit_image_scan_receipt_sha256'], 'old-qdrant_audit_image_scan_receipt_sha256')
        self.assertEqual(result['qdrant_stable_tag'], 'old-qdrant_stable_tag')
        self.assertEqual(result['postgres_image_id'], 'old-postgres_image_id')
        self.assertEqual(m.parse_contract(m.encode_contract(result).decode()), result)

    def test_missing_key_is_rejected(self):
        del self.fields['player_commit']
        with self.assertRaises(RuntimeError):
            m.updated_contract(self.fields, self.prepared, 'promotion')

    def test_duplicate_contract_key_is_rejected(self):
        with self.assertRaises(RuntimeError):
            m.parse_contract('status=completed\nstatus=failed\n')


def snapshot(points=770468, status='green', optimizer='ok', version='1.19.0', aliases=None):
    return {'version': version,
            'collections': {'song_audio': {'status': status, 'optimizer_status': optimizer, 'points_count': 68476, 'config': {'a': 1}},
                            'songs_v2_basis': {'status': 'green', 'optimizer_status': 'ok', 'points_count': points, 'config': {'b': 2}}},
            'aliases': aliases if aliases is not None else [['songs_v2_active', 'songs_v2_basis']]}


class Clock:
    def __init__(self):
        self.value = 0.0

    def monotonic(self):
        return self.value

    def sleep(self, seconds):
        self.value += seconds


class SnapshotTests(unittest.TestCase):
    def test_health_requires_version_green_and_ok(self):
        self.assertTrue(m.healthy_snapshot(snapshot()))
        for bad in (snapshot(status='yellow'), snapshot(optimizer={'error': 'x'}), snapshot(version='1.18.0'),
                    {'version': '1.19.0', 'collections': {}, 'aliases': []}):
            with self.subTest(bad=bad):
                self.assertFalse(m.healthy_snapshot(bad))

    def test_stable_snapshot_needs_two_equal_healthy_reads(self):
        reads = iter([snapshot(points=1), snapshot(points=2), snapshot(points=2)])
        clock = Clock()
        with patch.object(m, 'qdrant_snapshot', lambda: next(reads)), patch.object(m.time, 'sleep', clock.sleep):
            self.assertEqual(m.stable_snapshot()['collections']['songs_v2_basis']['points_count'], 2)
        self.assertEqual(clock.value, 2 * m.STABLE_SECONDS)

    def test_stable_snapshot_rejects_moving_or_unhealthy_data(self):
        for reads in ([snapshot(points=n) for n in range(20)], [snapshot(status='yellow')] * 20):
            with self.subTest(first=reads[0]['collections']['song_audio']['status']):
                values = iter(reads)
                with patch.object(m, 'qdrant_snapshot', lambda: next(values)), patch.object(m.time, 'sleep', lambda s: None):
                    with self.assertRaisesRegex(RuntimeError, 'stable'):
                        m.stable_snapshot()

    def wait(self, reads, expected, ready=None):
        clock = Clock()
        values = iter(reads)

        def get(path, timeout=30):
            if ready is not None and clock.value < ready:
                raise OSError('connection refused')
            return b'ok'

        with patch.object(m, 'qdrant_get', get), patch.object(m, 'qdrant_snapshot', lambda: next(values)), \
                patch.object(m.time, 'monotonic', clock.monotonic), patch.object(m.time, 'sleep', clock.sleep), \
                patch.object(m, 'save') as save:
            try:
                return m.wait_qdrant(expected)
            finally:
                self.saved = save

    def test_wait_returns_once_restart_matches_baseline(self):
        reads = [snapshot(status='grey'), snapshot()]
        self.assertEqual(self.wait(reads, snapshot(), ready=6), snapshot())

    def test_wait_rejects_changed_counts_after_restart(self):
        with self.assertRaisesRegex(RuntimeError, 'expected state'):
            self.wait([snapshot(points=770467)] * 200, snapshot())
        self.assertTrue(self.saved.called)

    def test_wait_rejects_lost_alias(self):
        with self.assertRaises(RuntimeError):
            self.wait([snapshot(aliases=[])] * 200, snapshot())

    def test_rollback_wait_needs_only_version_readiness(self):
        self.assertEqual(self.wait([snapshot(status='yellow')], None), snapshot(status='yellow'))

    def test_rollback_wait_rejects_other_version(self):
        with self.assertRaises(RuntimeError):
            self.wait([snapshot(version='1.18.0')] * 200, None)

    def test_never_ready_times_out(self):
        with self.assertRaises(RuntimeError):
            self.wait([], snapshot(), ready=10 ** 6)


class BackupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.original = m.BACKUPS
        m.BACKUPS = pathlib.Path(self.temp.name)

    def tearDown(self):
        m.BACKUPS = self.original
        self.temp.cleanup()

    def generation(self, name, status='complete', run=None):
        directory = m.BACKUPS / name
        directory.mkdir()
        (directory / 'manifest.json').write_text(json.dumps({'status': status, 'runId': run or name, 'completedAt': 'done'}))

    def test_newest_complete_generation_is_recorded(self):
        self.generation('qdrant-20261129T003437Z-aaaaaaaa')
        self.generation('qdrant-20261206T003437Z-e615bf01')
        (m.BACKUPS / 'notes').mkdir()
        result = m.latest_backup()
        self.assertEqual(result['runId'], 'qdrant-20261206T003437Z-e615bf01')
        self.assertEqual(len(result['manifestSha256']), 64)

    def test_incomplete_newest_generation_is_rejected(self):
        self.generation('qdrant-20261206T003437Z-e615bf01')
        self.generation('qdrant-20261213T003437Z-bbbbbbbb', status='running')
        with self.assertRaises(RuntimeError):
            m.latest_backup()

    def test_mismatched_run_id_is_rejected(self):
        self.generation('qdrant-20261206T003437Z-e615bf01', run='qdrant-20261129T003437Z-aaaaaaaa')
        with self.assertRaises(RuntimeError):
            m.latest_backup()

    def test_missing_backup_is_rejected(self):
        with self.assertRaises(RuntimeError):
            m.latest_backup()


def container(image=None, running=True, paused=False, health='healthy', networks=('backend_default',)):
    state = {'Running': running, 'Paused': paused, 'StartedAt': 'x'}
    if health:
        state['Health'] = {'Status': health}
    return {'Image': image or 'sha256:x', 'State': state, 'NetworkSettings': {'Networks': dict.fromkeys(networks, {})}}


class TargetTests(unittest.TestCase):
    def current(self, **qdrant):
        value = {name: container() for name in ('vocadb_postgres', *m.API_SLOTS)}
        value[m.NAME] = container(image=m.OLD, health=None, **qdrant)
        return value

    def test_running_production_qdrant_is_accepted(self):
        m.targets_healthy(self.current(), m.OLD)

    def test_reject_paused_stopped_other_image_or_network(self):
        for kwargs in ({'paused': True}, {'running': False}, {'networks': ('backend_default', 'bridge')}):
            with self.subTest(kwargs=kwargs), self.assertRaises(RuntimeError):
                m.targets_healthy(self.current(**kwargs), m.OLD)
        with self.assertRaises(RuntimeError):
            m.targets_healthy(self.current(), m.CANDIDATE)

    def test_reject_unhealthy_dependency(self):
        for name in ('vocadb_postgres', 'vocadb_api_b'):
            current = self.current()
            current[name] = container(health='starting')
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                m.targets_healthy(current, m.OLD)


@unittest.skipUnless(os.name == 'posix', 'Linux directory fsync contract')
class CompactionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.original = m.ROOT
        m.ROOT = pathlib.Path(self.temp.name) / 'run'
        (m.ROOT / 'scan-cache/db').mkdir(parents=True)
        self.payload = os.urandom(4096) * 8
        (m.ROOT / 'scan-cache/db/trivy.db').write_bytes(self.payload)

    def tearDown(self):
        m.ROOT = self.original
        self.temp.cleanup()

    def receipt(self, sha):
        (m.ROOT / 'qdrant-receipt.json').write_text(json.dumps({'database': {'dbSha256': sha, 'dbSize': len(self.payload)}}))

    def test_matching_payload_is_preserved_as_gzip(self):
        self.receipt(hashlib.sha256(self.payload).hexdigest())
        result = m.compact_scan_db()
        self.assertFalse((m.ROOT / 'scan-cache/db/trivy.db').exists())
        self.assertEqual(gzip.decompress((m.ROOT / 'scan-cache/db/trivy.db.gz').read_bytes()), self.payload)
        self.assertEqual(result['payloadSha256'], hashlib.sha256(self.payload).hexdigest())
        self.assertEqual(m.compact_scan_db(), result)

    def test_mismatch_keeps_raw_database(self):
        self.receipt('0' * 64)
        with self.assertRaises(RuntimeError):
            m.compact_scan_db()
        self.assertEqual((m.ROOT / 'scan-cache/db/trivy.db').read_bytes(), self.payload)
        self.assertFalse((m.ROOT / 'scan-cache/db/trivy.db.gz').exists())


@unittest.skipUnless(os.name == 'posix', 'Linux flock contract')
class BackupQuietTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.orig = m.BACKUPS
        m.BACKUPS = pathlib.Path(self.temp.name)
        (m.BACKUPS / '.backup.lock').touch()

    def tearDown(self):
        m.BACKUPS = self.orig
        self.temp.cleanup()

    def test_quiet_backup_is_held_and_released(self):
        import fcntl
        with m.backup_quiet():
            with open(m.BACKUPS / '.backup.lock') as other:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(other.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        with open(m.BACKUPS / '.backup.lock') as other:
            fcntl.flock(other.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_running_backup_refuses(self):
        import fcntl
        with open(m.BACKUPS / '.backup.lock') as other:
            fcntl.flock(other.fileno(), fcntl.LOCK_EX)
            with self.assertRaisesRegex(RuntimeError, 'backup is running'):
                with m.backup_quiet():
                    self.fail('entered')

    def test_unfinished_backup_refuses(self):
        (m.BACKUPS / '.qdrant-20261213T003000Z-0123abcd.partial').mkdir()
        with self.assertRaisesRegex(RuntimeError, 'unfinished'):
            with m.backup_quiet():
                self.fail('entered')

    def test_missing_lock_file_is_not_created(self):
        (m.BACKUPS / '.backup.lock').unlink()
        with self.assertRaises(FileNotFoundError):
            with m.backup_quiet():
                self.fail('entered')
        self.assertFalse((m.BACKUPS / '.backup.lock').exists())


@unittest.skipUnless(os.name == 'posix', 'Linux flock contract')
class LockTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.orig = (m.ROOT, m.RUNTIME_LOCK)
        m.ROOT = pathlib.Path(self.temp.name) / 'run'
        m.ROOT.mkdir()
        m.RUNTIME_LOCK = pathlib.Path(self.temp.name) / 'runtime.lock'
        m.RUNTIME_LOCK.touch()
        self.ctl = types.SimpleNamespace(state={'runId': 'test-run', 'phase': 'prepared'})

    def tearDown(self):
        m.ROOT, m.RUNTIME_LOCK = self.orig
        self.temp.cleanup()

    def marker(self, name):
        return m.ROOT.parent / name

    def existing(self, name, run='test-run', pid='99999999', boot=None):
        p = self.marker(name)
        p.mkdir(mode=0o700)
        extra = f'boot_id={boot}\n' if boot else ''
        m.atomic(p / 'owner', f'pid={pid}\ndeployment_id={run}\ndeployment_dir={m.ROOT}\nprivate_runtime={m.ROOT}\n{extra}'.encode())
        return p

    def test_success_removes_only_owned_markers(self):
        with m.maintenance_locks(self.ctl):
            self.assertTrue(self.marker('deploy.lock').is_dir())
            self.ctl.state['phase'] = 'completed'
        self.assertFalse(self.marker('deploy.lock').exists())
        self.assertFalse(self.marker('stateful-hardening.lock').exists())

    def test_preflight_failure_cleans_own_markers(self):
        with self.assertRaises(ValueError):
            with m.maintenance_locks(self.ctl):
                raise ValueError('preflight')
        self.assertFalse(self.marker('deploy.lock').exists())

    def test_unknown_recovery_retains_markers(self):
        with self.assertRaises(ValueError):
            with m.maintenance_locks(self.ctl):
                self.ctl.state['phase'] = 'recovery-required'
                raise ValueError('unknown')
        self.assertTrue(self.marker('deploy.lock').is_dir())
        self.assertTrue(self.marker('stateful-hardening.lock').is_dir())

    def test_foreign_owner_untouched(self):
        p = self.existing('deploy.lock', run='foreign')
        before = (p / 'owner').read_bytes()
        with self.assertRaises(RuntimeError):
            with m.maintenance_locks(self.ctl):
                pass
        self.assertEqual((p / 'owner').read_bytes(), before)
        self.assertFalse(self.marker('stateful-hardening.lock').exists())

    def test_dead_same_run_can_recover(self):
        self.existing('deploy.lock')
        self.existing('stateful-hardening.lock')
        self.ctl.state['phase'] = 'recovery-required'
        with m.maintenance_locks(self.ctl):
            self.ctl.state['phase'] = 'rolled-back'
        self.assertFalse(self.marker('deploy.lock').exists())

    def test_live_same_run_is_rejected(self):
        p = self.existing('stateful-hardening.lock', pid=str(os.getpid()))
        before = (p / 'owner').read_bytes()
        with self.assertRaises(RuntimeError):
            with m.maintenance_locks(self.ctl):
                pass
        self.assertEqual((p / 'owner').read_bytes(), before)

    def test_reused_pid_from_previous_boot_is_adopted(self):
        self.existing('deploy.lock', pid=str(os.getpid()), boot='previous-boot')
        self.existing('stateful-hardening.lock', pid=str(os.getpid()), boot='previous-boot')
        with m.maintenance_locks(self.ctl):
            self.assertIn(m.boot_id(), (self.marker('deploy.lock') / 'owner').read_text())
        self.assertFalse(self.marker('deploy.lock').exists())

    def test_failed_owner_write_leaves_no_marker(self):
        with patch.object(m, 'atomic', side_effect=OSError('disk full')):
            with self.assertRaises(OSError):
                with m.maintenance_locks(self.ctl):
                    pass
        self.assertFalse(self.marker('stateful-hardening.lock').exists())
        self.assertFalse(self.marker('deploy.lock').exists())


class FakeController:
    def __init__(self, phase='prepared', gate=None, held=''):
        self.state = {'phase': phase, 'gateToken': 'own-token'}
        self.gate_results = list(gate or [])
        self.held = held
        self.calls = []

    def mark(self, phase, **fields):
        self.calls.append(('mark', phase))
        self.state = {**self.state, **fields, 'phase': phase}

    def gate(self, container, release=False):
        self.calls.append(('release' if release else 'gate',))
        result = self.gate_results.pop(0) if self.gate_results else None
        if isinstance(result, BaseException):
            raise result

    def query(self, container, sql):
        self.calls.append(('query',))
        if isinstance(self.held, BaseException):
            raise self.held
        return self.held

    def resume_api(self):
        self.calls.append(('resume',))

    def api_ready(self, smoke=True):
        self.calls.append(('api-ready', smoke))


class NoGateScripts:
    """No gate script of this run is in flight, and retries do not sleep."""

    def setUp(self):
        self.quiet = [patch.object(m.time, 'sleep', lambda seconds: None),
                      patch.object(m, 'gate_scripts_running', lambda token: [])]
        for item in self.quiet:
            item.start()
        super().setUp()

    def tearDown(self):
        super().tearDown()
        for item in self.quiet:
            item.stop()


class GateTests(NoGateScripts, unittest.TestCase):
    def test_gate_script_in_flight_is_awaited_before_deciding(self):
        pending = [[4321], []]
        ctl = FakeController(gate=[m.Termination('stop')], held='own-token')
        with patch.object(m, 'gate_scripts_running', lambda token: pending.pop(0)):
            with self.assertRaises(m.Termination):
                m.gate_or_stay_prepared(ctl)
        self.assertEqual(pending, [])
        self.assertIn(('release',), ctl.calls)
        self.assertEqual(ctl.state['phase'], 'prepared')

    def test_refused_give_back_is_retried(self):
        ctl = FakeController(gate=[m.Termination('stop'), RuntimeError('reader lease'), None], held='own-token')
        with self.assertRaises(m.Termination):
            m.gate_or_stay_prepared(ctl)
        self.assertEqual(ctl.calls.count(('release',)), 2)
        self.assertEqual(ctl.state['phase'], 'prepared')

    def test_busy_gate_keeps_run_prepared(self):
        ctl = FakeController(gate=[RuntimeError('busy')] * m.GATE_ATTEMPTS, held='')
        with self.assertRaisesRegex(RuntimeError, 'stayed busy'):
            m.gate_or_stay_prepared(ctl)
        self.assertEqual(ctl.state['phase'], 'prepared')
        self.assertEqual(ctl.calls.count(('gate',)), m.GATE_ATTEMPTS)
        self.assertNotIn(('release',), ctl.calls)

    def test_foreign_gate_is_never_released(self):
        ctl = FakeController(gate=[RuntimeError('busy')] * m.GATE_ATTEMPTS, held='foreign-token')
        with self.assertRaises(RuntimeError):
            m.gate_or_stay_prepared(ctl)
        self.assertNotIn(('release',), ctl.calls)

    def test_lost_answer_adopts_own_gate(self):
        ctl = FakeController(gate=[RuntimeError('answer lost')], held='own-token')
        m.gate_or_stay_prepared(ctl)
        self.assertEqual(ctl.calls.count(('gate',)), 1)
        self.assertEqual(ctl.state['phase'], 'prepared')

    def test_interrupted_gate_releases_own_gate_and_stays_prepared(self):
        ctl = FakeController(gate=[m.Termination('stop')], held='own-token')
        with self.assertRaises(m.Termination):
            m.gate_or_stay_prepared(ctl)
        self.assertIn(('release',), ctl.calls)
        self.assertEqual(ctl.state['phase'], 'prepared')

    def test_unconfirmed_state_requires_recovery(self):
        ctl = FakeController(gate=[m.Termination('stop')], held=RuntimeError('no answer'))
        with self.assertRaises(m.Termination):
            m.gate_or_stay_prepared(ctl)
        self.assertEqual(ctl.state['phase'], 'recovery-required')

    def test_termination_is_not_an_ordinary_error(self):
        self.assertFalse(issubclass(m.Termination, Exception))
        with self.assertRaises(m.Termination):
            m.terminate()


class BaselineTests(NoGateScripts, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.save = patch.object(m, 'save')
        self.saved = self.save.start()

    def tearDown(self):
        self.save.stop()
        super().tearDown()

    def test_stable_baseline_keeps_gate(self):
        ctl = FakeController(held='own-token')
        with patch.object(m, 'stable_snapshot', lambda: snapshot()):
            self.assertEqual(m.baseline_or_stay_prepared(ctl), snapshot())
        self.assertNotIn(('release',), ctl.calls)
        self.saved.assert_called_once_with('qdrant.before.json', snapshot())

    def test_failed_baseline_record_releases_own_gate(self):
        ctl = FakeController(held='own-token')
        self.saved.side_effect = OSError('disk full')
        with patch.object(m, 'stable_snapshot', lambda: snapshot()):
            with self.assertRaises(OSError):
                m.baseline_or_stay_prepared(ctl)
        self.assertIn(('release',), ctl.calls)
        self.assertEqual(ctl.state['phase'], 'prepared')

    def test_unstable_baseline_releases_own_gate_and_stays_prepared(self):
        for error in (RuntimeError('moving'), m.Termination('stop')):
            ctl = FakeController(held='own-token')
            with self.subTest(error=error), patch.object(m, 'stable_snapshot', side_effect=error):
                with self.assertRaises(type(error)):
                    m.baseline_or_stay_prepared(ctl)
                self.assertIn(('release',), ctl.calls)
                self.assertEqual(ctl.state['phase'], 'prepared')

    def test_unconfirmed_gate_after_unstable_baseline_requires_recovery(self):
        ctl = FakeController(held=RuntimeError('no answer'))
        with patch.object(m, 'stable_snapshot', side_effect=RuntimeError('moving')):
            with self.assertRaises(RuntimeError):
                m.baseline_or_stay_prepared(ctl)
        self.assertEqual(ctl.state['phase'], 'recovery-required')


class FailureTests(unittest.TestCase):
    def run_failure(self, ctl, released):
        with patch.object(m, 'recover') as recover:
            m.after_apply_failure(ctl, released, m.CANDIDATE, {'before': True})
        return recover

    def test_released_gate_is_completed_not_rolled_back(self):
        ctl = FakeController(phase='publishing-contract')
        recover = self.run_failure(ctl, True)
        self.assertFalse(recover.called)
        self.assertEqual(ctl.state['phase'], 'completed')

    def test_lost_release_answer_is_completed_not_rolled_back(self):
        ctl = FakeController(phase='publishing-contract', held='')
        recover = self.run_failure(ctl, False)
        self.assertFalse(recover.called)
        self.assertEqual(ctl.state['phase'], 'completed')

    def test_later_pipeline_gate_means_release_committed(self):
        ctl = FakeController(phase='publishing-contract', held='pipeline-token')
        recover = self.run_failure(ctl, False)
        self.assertFalse(recover.called)
        self.assertEqual(ctl.state['phase'], 'completed')

    def test_failed_release_rolls_back(self):
        ctl = FakeController(phase='publishing-contract', held='own-token')
        recover = self.run_failure(ctl, False)
        self.assertTrue(recover.called)
        self.assertEqual(ctl.state['phase'], 'recovery-required')

    def test_unknown_gate_state_rolls_back(self):
        ctl = FakeController(phase='publishing-contract', held=RuntimeError('no answer'))
        self.assertTrue(self.run_failure(ctl, False).called)

    def test_failure_before_publication_rolls_back(self):
        ctl = FakeController(phase='qdrant-created')
        recover = self.run_failure(ctl, False)
        self.assertTrue(recover.called)
        self.assertNotIn(('query',), ctl.calls)


class RecoverTests(unittest.TestCase):
    """Drive recover() against a fake Docker to check the exact restore sequence."""

    def setUp(self):
        self.old = {'Id': 'o' * 64, 'Name': '/' + m.NAME, 'Image': m.OLD,
                    'NetworkSettings': {'Networks': {'backend_default': {'IPAddress': '172.18.0.2', 'IPAMConfig': None,
                                                                         'Aliases': ['vocadb_qdrant', 'qdrant', 'o' * 12]}}},
                    'State': {'Running': True, 'StartedAt': '2026-10-13T13:36:00Z'}}
        self.before = {m.NAME: self.old}
        self.prepared = {'image': m.CANDIDATE, 'old': m.OLD}

    def new(self):
        return {'Id': 'n' * 64, 'Image': m.CANDIDATE, 'Name': '/' + m.NAME,
                'NetworkSettings': {'Networks': {'backend_default': {}}}, 'State': {'Running': True}}

    def parked_old(self, running=False):
        return {**copy.deepcopy(self.old), 'Name': '/' + m.NAME + '_rollback_' + m.SUFFIX,
                'NetworkSettings': {'Networks': {}}, 'State': {'Running': running}}

    def restored_old(self):
        """The old container as an earlier recover left it: renamed back, reconnected and restarted."""
        item = copy.deepcopy(self.old)
        item['State']['StartedAt'] = '2026-12-13T01:05:00Z'
        return item

    def run_recover(self, docker, phase='qdrant-created', held='own-token', wait=None, scripts=None, **state):
        self.commands = []
        self.writes = []
        scripts = scripts or (lambda token: [])

        def call(args, input=None, timeout=300):
            self.commands.append(args)
            docker.apply(args)
            return b''

        self.ctl = FakeController(phase=phase, held=held)
        self.ctl.state.update(state)
        with patch.object(m, 'call', call), patch.object(m, 'inspect', docker.inspect), \
                patch.object(m, 'load', lambda name: self.prepared), \
                patch.object(m, 'wait_qdrant', wait or (lambda *a, **k: snapshot())), \
                patch.object(m, 'atomic', lambda p, data: self.writes.append(p)), \
                patch.object(m, 'gate_scripts_running', scripts), patch.object(m.time, 'sleep', lambda s: None), \
                patch.object(m.Path, 'read_bytes', lambda self: b'contract-before'):
            m.recover(self.ctl, self.before)

    def test_failed_replacement_is_parked_and_old_restored(self):
        self.run_recover(FakeDocker([self.new(), self.parked_old()]))
        self.assertEqual(self.commands, [
            ['docker', 'stop', '--time', '120', 'n' * 64],
            ['docker', 'rename', 'n' * 64, m.NAME + '_failed_' + m.SUFFIX],
            ['docker', 'network', 'disconnect', 'backend_default', 'n' * 64],
            ['docker', 'rename', 'o' * 64, m.NAME],
            ['docker', 'network', 'connect', '--alias', 'qdrant', '--alias', 'vocadb_qdrant', 'backend_default', 'o' * 64],
            ['docker', 'start', 'o' * 64],
            ['docker', 'tag', m.OLD, m.STABLE]])
        self.assertEqual(self.writes, [m.CONTRACT])
        self.assertEqual(self.ctl.calls[-8:], [('resume',), ('query',), ('mark', 'rolling-back'), ('release',),
                                               ('mark', 'rolling-back'), ('resume',), ('api-ready', False),
                                               ('mark', 'rolled-back')])
        self.assertEqual(self.ctl.state['failedPhase'], 'qdrant-created')
        self.assertTrue(self.ctl.state['writerGateReleased'])
        self.assertEqual((self.ctl.state['qdrantAddress'], self.ctl.state['sameAddress']), ('172.18.0.2', True))

    def test_static_address_is_reconnected_statically(self):
        self.old['NetworkSettings']['Networks']['backend_default']['IPAMConfig'] = {'IPv4Address': '172.18.0.2'}
        self.run_recover(FakeDocker([self.new(), self.parked_old()]))
        self.assertIn(['docker', 'network', 'connect', '--ip', '172.18.0.2', '--alias', 'qdrant', '--alias', 'vocadb_qdrant',
                       'backend_default', 'o' * 64], self.commands)

    def test_untouched_container_only_restores_identity_and_gate(self):
        self.run_recover(FakeDocker([copy.deepcopy(self.old)]), phase='writers-gated')
        self.assertEqual(self.commands, [['docker', 'tag', m.OLD, m.STABLE]])
        self.assertIn(('release',), self.ctl.calls)

    def test_interrupted_stop_is_settled_before_restart(self):
        self.run_recover(FakeDocker([copy.deepcopy(self.old)]), phase='recovery-required', previousPhase='qdrant-replacing')
        self.assertEqual(self.commands[:2], [['docker', 'stop', '--time', '120', 'o' * 64], ['docker', 'start', 'o' * 64]])

    def test_unknown_replacement_is_preserved_but_api_resumed(self):
        docker = FakeDocker([{'Id': 'x' * 64, 'Image': 'sha256:unknown', 'Name': '/' + m.NAME, 'State': {}}])
        with self.assertRaisesRegex(RuntimeError, 'Unknown replacement'):
            self.run_recover(docker)
        self.assertEqual(self.commands, [])
        self.assertIn(('resume',), self.ctl.calls)
        self.assertNotIn(('release',), self.ctl.calls)

    def test_failed_restart_still_resumes_api(self):
        def wait(*args, **kwargs):
            raise RuntimeError('Qdrant did not return to the expected state')
        with self.assertRaises(RuntimeError):
            self.run_recover(FakeDocker([self.new(), self.parked_old()]), wait=wait)
        self.assertIn(('resume',), self.ctl.calls)
        self.assertNotIn(('api-ready', False), self.ctl.calls)
        self.assertEqual((self.ctl.state['phase'], self.ctl.state['failedPhase']), ('rolling-back', 'qdrant-created'))

    def test_committed_release_is_completed_not_rolled_back(self):
        for held, state in (('', {'phase': 'publishing-contract'}),
                            ('', {'phase': 'recovery-required', 'previousPhase': 'publishing-contract'}),
                            ('pipeline-token', {'phase': 'publishing-contract'})):
            with self.subTest(held=held, state=state):
                phase = state.pop('phase')
                self.run_recover(FakeDocker([self.new(), self.parked_old()]), phase=phase, held=held, **state)
                self.assertEqual(self.commands, [])
                self.assertEqual(self.ctl.state['phase'], 'completed')
                self.assertTrue(self.ctl.state['completedAfterError'])

    def test_unanswered_gate_during_publication_touches_nothing(self):
        with self.assertRaises(RuntimeError):
            self.run_recover(FakeDocker([self.new(), self.parked_old()]), phase='publishing-contract',
                             held=RuntimeError('no answer'))
        self.assertEqual(self.commands, [])
        self.assertNotIn(('resume',), self.ctl.calls)

    def test_rerun_leaves_restored_qdrant_running(self):
        # The first recover restored and restarted the old container and released the gate, then failed.
        self.run_recover(FakeDocker([self.restored_old()]), phase='rolling-back', held='',
                         failedPhase='qdrant-replacing', writerGateReleased=True)
        self.assertEqual(self.commands, [['docker', 'tag', m.OLD, m.STABLE]])
        self.assertNotIn(('release',), self.ctl.calls)
        self.assertEqual(self.ctl.state['phase'], 'rolled-back')
        self.assertTrue(self.ctl.state['writerGateReleased'])
        self.assertFalse(self.ctl.state['foreignGatePresent'])

    def test_rerun_counts_a_late_commit_of_its_own_release(self):
        for held in ('', 'pipeline-token'):
            with self.subTest(held=held):
                self.run_recover(FakeDocker([self.restored_old()]), phase='rolling-back', held=held,
                                 failedPhase='qdrant-created', releaseAttempted=True)
                self.assertNotIn(('release',), self.ctl.calls)
                self.assertTrue(self.ctl.state['writerGateReleased'])
                self.assertEqual(self.ctl.state['foreignGatePresent'], bool(held))

    def test_api_is_resumed_before_the_release(self):
        self.run_recover(FakeDocker([self.new(), self.parked_old()]))
        self.assertLess(self.ctl.calls.index(('resume',)), self.ctl.calls.index(('release',)))

    def test_rerun_of_publication_rollback_is_not_marked_completed(self):
        self.run_recover(FakeDocker([self.restored_old()]), phase='rolling-back', held='',
                         failedPhase='publishing-contract', writerGateReleased=True)
        self.assertEqual(self.ctl.state['phase'], 'rolled-back')
        self.assertEqual(self.writes, [m.CONTRACT])

    def test_rerun_repeats_an_interrupted_settling_stop(self):
        self.run_recover(FakeDocker([copy.deepcopy(self.old)]), phase='rolling-back', failedPhase='qdrant-replacing')
        self.assertEqual(self.commands[:2], [['docker', 'stop', '--time', '120', 'o' * 64], ['docker', 'start', 'o' * 64]])

    def test_release_in_flight_is_awaited_before_deciding(self):
        pending = [[4321], []]
        self.run_recover(FakeDocker([self.new(), self.parked_old()]), phase='publishing-contract', held='',
                         scripts=lambda token: pending.pop(0))
        self.assertEqual(pending, [])
        self.assertEqual(self.commands, [])
        self.assertEqual(self.ctl.state['phase'], 'completed')

    def test_release_still_running_touches_nothing(self):
        clock = iter(range(0, 10 ** 6, 100))
        with patch.object(m.time, 'monotonic', lambda: next(clock)):
            with self.assertRaisesRegex(RuntimeError, 'still running'):
                self.run_recover(FakeDocker([self.new(), self.parked_old()]), phase='publishing-contract',
                                 scripts=lambda token: [4321])
        self.assertEqual(self.commands, [])
        self.assertEqual(self.ctl.state['phase'], 'publishing-contract')
        self.assertNotIn(('resume',), self.ctl.calls)

    def test_changed_address_is_recorded(self):
        docker = FakeDocker([self.new(), self.parked_old()])
        original = docker.apply

        def apply(args):
            original(args)
            if args[1:3] == ['network', 'connect']:
                docker.find(args[-1])['NetworkSettings']['Networks']['backend_default']['IPAddress'] = '172.18.0.4'
        docker.apply = apply
        self.run_recover(docker)
        self.assertEqual((self.ctl.state['qdrantAddress'], self.ctl.state['sameAddress']), ('172.18.0.4', False))

    def test_held_gate_during_publication_rolls_back(self):
        self.run_recover(FakeDocker([self.new(), self.parked_old()]), phase='publishing-contract')
        self.assertIn(['docker', 'start', 'o' * 64], self.commands)
        self.assertEqual(self.ctl.state['phase'], 'rolled-back')


class FakeDocker:
    """Containers addressed by ID or by current name, like `docker inspect`."""

    def __init__(self, items):
        self.items = items

    def inspect(self, name):
        for item in self.items:
            if name == item['Id'] or item['Name'] == '/' + name:
                return copy.deepcopy(item)
        raise RuntimeError('No such container: ' + name)

    def find(self, identifier):
        return next(item for item in self.items if item['Id'] == identifier)

    def apply(self, args):
        if args[1] == 'rename':
            self.find(args[2])['Name'] = '/' + args[3]
        elif args[1] == 'stop':
            self.find(args[-1])['State']['Running'] = False
        elif args[1] == 'start':
            self.find(args[-1])['State']['Running'] = True
        elif args[1:3] == ['network', 'disconnect']:
            self.find(args[-1])['NetworkSettings']['Networks'].pop(args[3], None)
        elif args[1:3] == ['network', 'connect']:
            address = args[args.index('--ip') + 1] if '--ip' in args else '172.18.0.2'
            self.find(args[-1])['NetworkSettings']['Networks'][args[-2]] = {'IPAddress': address}


class ReleaseGateTests(unittest.TestCase):
    def release(self, ctl, attempts=m.GATE_ATTEMPTS):
        with patch.object(m, 'gate_scripts_running', lambda token: []), patch.object(m.time, 'sleep', lambda s: None):
            m.release_gate(ctl, attempts=attempts)

    def test_busy_release_is_retried(self):
        ctl = FakeController(gate=[RuntimeError('busy'), None], held='own-token')
        self.release(ctl)
        self.assertEqual(ctl.calls.count(('release',)), 2)

    def test_lost_answer_of_committed_release_is_success(self):
        for held in ('', 'pipeline-token'):
            with self.subTest(held=held):
                ctl = FakeController(gate=[RuntimeError('lost')], held=held)
                self.release(ctl)
                self.assertEqual(ctl.calls.count(('release',)), 1)

    def test_release_gives_up_after_attempts(self):
        ctl = FakeController(gate=[RuntimeError('busy')] * 3, held='own-token')
        with self.assertRaisesRegex(RuntimeError, 'busy'):
            self.release(ctl, attempts=3)
        self.assertEqual(ctl.calls.count(('release',)), 3)

    def test_unanswered_postgres_is_retried_not_trusted(self):
        ctl = FakeController(gate=[RuntimeError('lost'), None], held=RuntimeError('no answer'))
        self.release(ctl)
        self.assertEqual(ctl.calls.count(('release',)), 2)


@unittest.skipUnless(os.name == 'posix' and os.path.isdir('/proc'), 'Linux /proc')
class GateScriptTests(unittest.TestCase):
    def test_psql_with_run_token_is_found(self):
        import subprocess
        process = subprocess.Popen(['psql', '-c', 'sleep 5; true', 'x', '-v', 'token=run-secret'], executable='/bin/sh')
        try:
            self.assertIn(process.pid, m.gate_scripts_running('run-secret'))
            self.assertNotIn(process.pid, m.gate_scripts_running('other-secret'))
        finally:
            process.kill()
            process.wait()
        self.assertNotIn(process.pid, m.gate_scripts_running('run-secret'))


class RecoverRefusalTests(NoGateScripts, unittest.TestCase):
    def test_recover_refuses_finished_or_untouched_runs(self):
        for phase in (None, 'prepared', 'completed', 'rolled-back'):
            with self.subTest(phase=phase):
                ctl = FakeController(phase=phase)
                with self.assertRaisesRegex(RuntimeError, 'Nothing to roll back'):
                    m.recover(ctl)
                self.assertEqual(ctl.calls, [])

    def test_prepared_release_needs_own_gate(self):
        for held in ('', 'foreign-token'):
            with self.subTest(held=held):
                ctl = FakeController(held=held)
                with self.assertRaises(RuntimeError):
                    m.release_prepared_gate(ctl)
                self.assertNotIn(('release',), ctl.calls)

    def test_prepared_release_frees_own_gate(self):
        ctl = FakeController(held='own-token')
        m.release_prepared_gate(ctl)
        self.assertIn(('release',), ctl.calls)
        self.assertEqual(ctl.state['phase'], 'prepared')


class NameTests(unittest.TestCase):
    def test_reserved_names_must_be_free(self):
        m.reserved_names_free({m.NAME: {}, 'vocadb_postgres': {}})
        for name in (m.NAME + '_rollback_' + m.SUFFIX, m.NAME + '_failed_' + m.SUFFIX):
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                m.reserved_names_free({m.NAME: {}, name: {}})

    def test_aliases_ignore_own_short_id(self):
        item = {'Id': 'n' * 64, 'NetworkSettings': {'Networks': {'backend_default': {'Aliases': ['qdrant', 'n' * 12]}}}}
        self.assertEqual(m.endpoint_aliases(item), {'qdrant'})

    def test_effective_phase_sees_through_recovery_marker(self):
        self.assertEqual(m.effective_phase({'phase': 'recovery-required', 'previousPhase': 'qdrant-created'}), 'qdrant-created')
        self.assertEqual(m.effective_phase({'phase': 'api-paused'}), 'api-paused')

    def test_constants_are_filled_in(self):
        self.assertRegex(m.CANDIDATE, r'^sha256:[0-9a-f]{64}$')
        self.assertNotEqual(m.CANDIDATE, m.OLD)
        self.assertRegex(m.REV, r'^[0-9a-f]{40}$')


TZDATA_OLD = 'tzdata\ttzdata\t2026b-0+deb13u1\t2026b-0+deb13u1\tall'
TZDATA_NEW = 'tzdata\ttzdata\t2026c-0+deb13u1\t2026c-0+deb13u1\tall'


class PlanTests(unittest.TestCase):
    def refused(self, data, message='Plan'):
        with self.assertRaisesRegex(RuntimeError, message):
            m.read_plan(data)

    def test_plan_of_2026_12_10_reproduces_its_constants(self):
        self.assertEqual(m.REV, '6fed27e606fdf56eddd1dd1d081a907522d6c892')
        self.assertEqual(m.ROOT.as_posix(), '/var/lib/diva-player-deploy/qdrant-refresh-20261209-6fed27e')
        self.assertEqual(m.CI.as_posix(),
                         '/home/orangepi/.local/state/diva-player/qdrant-refresh-20261209-tools/ci-approved.json')
        self.assertEqual(m.CI_RUN, 48300520468)
        self.assertEqual(m.ROLLBACK, 'diva-player-qdrant:rollback-20261209-6fed27e')
        self.assertEqual(m.SUFFIX, '20261209_6fed27e')
        self.assertEqual(m.OLD, 'sha256:76611679283a212bf8bfa6f40bb49caf7b8116382b5677abb8ccc46636b2ff46')
        self.assertEqual(m.CANDIDATE, 'sha256:87b953dac620bca8ac229fad149b4dab7a4c736d47d99d19d3e7d68bf1455957')
        self.assertEqual(m.DOCKERFILE_SHA, 'd332456de49df3188acb98412ff75ffbff516748781c3a5e01afecea76004cf9')
        self.assertEqual(m.PACKAGE_COUNT, 7)
        self.assertEqual(m.PACKAGE_CHANGES, {OLD_LIBC: NEW_LIBC})
        self.assertEqual(m.changed_packages(), 'libc6')

    def test_operator_path_names_this_file(self):
        self.assertEqual((SCRIPTS.parent / m.OPERATOR).resolve(), (SCRIPTS / 'sbc-stateful/qdrant-refresh.py').resolve())
        self.assertIn(m.OPERATOR, m.__doc__)

    def test_owner_command_checks_operator_and_plan_before_prepare(self):
        command = [line.strip() for line in m.__doc__.splitlines() if line.strip().startswith('ssh -t diva-sbc')]
        self.assertEqual(len(command), 1)
        steps = command[0].split('; ')
        self.assertEqual(steps[0], "ssh -t diva-sbc 'sudo sh -c ''set -e")
        self.assertEqual(sum('sha256sum -c -' in step for step in steps), 2)
        order = [next(i for i, step in enumerate(steps) if key in step)
                 for key in ('$d/operator.py | sha256sum', '$d/plan.json | sha256sum', 'operator.py prepare $d/plan.json',
                             'cd /var/lib/diva-player-deploy/qdrant-refresh-<DATE>-<REV7>', 'operator.py apply',
                             'operator.py verify')]
        self.assertEqual(order, sorted(order))

    def test_configure_names_follow_the_plan(self):
        self.addCleanup(m.configure, m.read_plan(PLAN_BYTES))
        m.configure(m.read_plan(plan_bytes(commit='0123456789abcdef0123456789abcdef01234567', date='20270115',
                                           packageChanges=[[OLD_LIBC, NEW_LIBC], [TZDATA_OLD, TZDATA_NEW]])))
        self.assertEqual(m.ROOT.as_posix(), '/var/lib/diva-player-deploy/qdrant-refresh-20270115-0123456')
        self.assertEqual(m.ROLLBACK, 'diva-player-qdrant:rollback-20270115-0123456')
        self.assertEqual(m.SUFFIX, '20270115_0123456')
        self.assertEqual(m.changed_packages(), 'libc6, tzdata')

    def test_malformed_files_refused(self):
        for data in (b'', b'{', b'[]', b'"plan"', b'null', PLAN_BYTES[:-3], b'\xff' + PLAN_BYTES,
                     b'\xef\xbb\xbf' + PLAN_BYTES, PLAN_BYTES.replace(b'{', b'{"kind": "qdrant-refresh", ', 1),
                     PLAN_BYTES + b' ' * 65536):
            with self.subTest(data=data[:40]):
                self.refused(data)
        with self.assertRaises(RuntimeError):
            m.read_plan(PLAN_BYTES.decode())

    def test_non_finite_numbers_refused(self):
        for constant in ('NaN', 'Infinity', '-Infinity'):
            with self.subTest(constant=constant):
                self.refused(json.dumps(PLAN).replace('48300520468', constant).encode())

    def test_keys_must_match_exactly(self):
        for key in PLAN:
            with self.subTest(missing=key):
                value = copy.deepcopy(PLAN)
                del value[key]
                self.refused(json.dumps(value).encode(), 'Plan keys')
        self.refused(plan_bytes(audit=BUILD_PLAN['audit']), 'Plan keys')

    def test_wrong_kind_refused(self):
        for kind in ('postgres-refresh', 'qdrant-build-stage', 'Qdrant-Refresh', '', None):
            with self.subTest(kind=kind):
                self.refused(plan_bytes(kind=kind), 'not a Qdrant refresh plan')

    def test_commit_must_be_full_lowercase_hex(self):
        for commit in ('6fed27e', PLAN['commit'].upper(), PLAN['commit'] + '0', PLAN['commit'][:39] + 'g',
                       PLAN['commit'] + '\n', 1, None):
            with self.subTest(commit=commit):
                self.refused(plan_bytes(commit=commit), 'commit')

    def test_date_must_be_a_calendar_day(self):
        for date in ('2026129', '2026-12-09', '20261332', '20260229', '202612090', 20261209, None):
            with self.subTest(date=date):
                self.refused(plan_bytes(date=date), 'date')

    def test_ci_run_must_be_a_positive_integer(self):
        for run in ('48300520468', 0, -1, True, 1.5, None):
            with self.subTest(run=run):
                self.refused(plan_bytes(ciRun=run), 'ciRun')

    def test_ci_evidence_must_be_a_json_file_in_the_state_directory(self):
        for value in ('ci-approved.json', '/home/orangepi/.local/state/diva-player/x/../ci-approved.json',
                      '/home/orangepi/.local/state/diva-player/../../../../root/ci.json',
                      '//home/orangepi/.local/state/diva-player/x/ci-approved.json',
                      '/home/orangepi/.local/state/diva-player/x/ci-approved.txt',
                      '/home/orangepi/.local/state/diva-player/x/ci-approved.json/', '/tmp/ci-approved.json', 1, None):
            with self.subTest(value=value):
                self.refused(plan_bytes(ciEvidence=value), 'ciEvidence')

    def test_images_must_be_distinct_image_ids(self):
        for key in ('candidate', 'production'):
            for value in (PLAN[key][7:], 'diva-player-qdrant:v1.19.0-hardened-r1', PLAN[key] + '0',
                          'sha256:' + PLAN[key][7:].upper(), None):
                with self.subTest(key=key, value=value):
                    self.refused(plan_bytes(**{key: value}), key)
        self.refused(plan_bytes(candidate=PLAN['production']), 'candidate is the production image')

    def test_dockerfile_and_count(self):
        for value in (PLAN['dockerfileSha256'][:63], 'sha256:' + PLAN['dockerfileSha256'], PLAN['dockerfileSha256'].upper(), 1):
            with self.subTest(dockerfile=value):
                self.refused(plan_bytes(dockerfileSha256=value), 'dockerfileSha256')
        for value in (0, -7, '7', True, 7.0, None):
            with self.subTest(count=value):
                self.refused(plan_bytes(packageCount=value), 'packageCount must')

    def test_package_changes_must_be_pairs_of_rows(self):
        for changes in ([], {}, OLD_LIBC, [OLD_LIBC, NEW_LIBC], [[OLD_LIBC]], [[OLD_LIBC, NEW_LIBC, NEW_LIBC]],
                        [[OLD_LIBC, 'libc6\tglibc\t2.41-12+deb13u6\tarm64']], [[OLD_LIBC, NEW_LIBC + '\textra']],
                        [[OLD_LIBC, 'libc6\tglibc\t\t2.41-12+deb13u6\tarm64']], [[OLD_LIBC, NEW_LIBC + '\n']],
                        [[OLD_LIBC + '\r', NEW_LIBC]], [[OLD_LIBC, 1]], [[OLD_LIBC, NEW_LIBC]] * 2,
                        [[OLD_LIBC, OLD_LIBC]], [[OLD_LIBC, NEW_LIBC.replace('libc6\t', 'libc-bin\t')]],
                        [[OLD_LIBC, NEW_LIBC], [OLD_LIBC, NEW_LIBC.replace('u6', 'u7')]]):
            with self.subTest(changes=changes):
                self.refused(plan_bytes(packageChanges=changes), 'packageChanges')
        self.refused(plan_bytes(packageCount=1, packageChanges=[[OLD_LIBC, NEW_LIBC], [TZDATA_OLD, TZDATA_NEW]]),
                     'packageChanges')


class StartTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(m.configure, m.read_plan(PLAN_BYTES))
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.deploy = pathlib.Path(self.temp.name)

    def frozen(self, name, data=PLAN_BYTES):
        directory = self.deploy / name
        directory.mkdir()
        (directory / 'plan.json').write_bytes(data)
        (directory / 'operator.py').write_bytes(b'')
        return directory / 'operator.py'

    def test_prepare_reads_and_returns_the_given_plan(self):
        other = plan_bytes(date='20270115')
        plan = self.deploy / 'plan.json'
        plan.write_bytes(other)
        self.assertEqual(m.start('prepare', str(plan), __file__), other)
        self.assertEqual(m.ROOT.name, 'qdrant-refresh-20270115-6fed27e')

    def test_prepare_needs_a_valid_plan(self):
        with self.assertRaisesRegex(RuntimeError, 'prepare needs the plan file'):
            m.start('prepare', None, __file__)
        plan = self.deploy / 'plan.json'
        plan.write_bytes(plan_bytes(candidate=PLAN['production']))
        with self.assertRaisesRegex(RuntimeError, 'candidate is the production image'):
            m.start('prepare', str(plan), __file__)

    def test_other_actions_take_no_plan_argument(self):
        for action in ('apply', 'verify', 'recover', 'rescan'):
            with self.subTest(action=action), self.assertRaisesRegex(RuntimeError, 'pass no plan file'):
                m.start(action, 'plan.json', __file__)

    def test_other_actions_read_the_frozen_plan_in_their_run_directory(self):
        operator = self.frozen('qdrant-refresh-20261209-6fed27e')
        with patch.object(m, 'DEPLOY', self.deploy):
            for action in ('apply', 'verify', 'recover', 'rescan'):
                with self.subTest(action=action):
                    self.assertIsNone(m.start(action, None, str(operator)))
                    self.assertEqual(m.ROOT, self.deploy / 'qdrant-refresh-20261209-6fed27e')
                    self.assertEqual(m.CANDIDATE, PLAN['candidate'])

    def test_missing_frozen_plan_refused(self):
        directory = self.deploy / 'qdrant-refresh-20261209-6fed27e'
        directory.mkdir()
        with patch.object(m, 'DEPLOY', self.deploy), self.assertRaisesRegex(RuntimeError, 'No frozen plan'):
            m.start('apply', None, str(directory / 'operator.py'))

    def test_frozen_copy_runs_only_from_its_run_directory(self):
        for name, data in (('copy-elsewhere', PLAN_BYTES),
                           ('qdrant-refresh-20261209-6fed27e', plan_bytes(date='20261210')),
                           ('stateful-refresh-20261209-6fed27e', PLAN_BYTES)):
            operator = self.frozen(name, data)
            with self.subTest(name=name), patch.object(m, 'DEPLOY', self.deploy), \
                    self.assertRaisesRegex(RuntimeError, 'Run apply from the frozen'):
                m.start('apply', None, str(operator))

    def test_invalid_frozen_plan_refused(self):
        operator = self.frozen('qdrant-refresh-20261209-6fed27e', plan_bytes(kind='postgres-refresh'))
        with patch.object(m, 'DEPLOY', self.deploy), self.assertRaisesRegex(RuntimeError, 'not a Qdrant refresh plan'):
            m.start('recover', None, str(operator))


class CheckoutTests(unittest.TestCase):
    def fake(self, head=None, dirty=b'', main=None, blob=None):
        calls = []

        def call(args, input=None, timeout=300):
            calls.append(args)
            if args[-2:] == ['rev-parse', 'HEAD']:
                return ((head or m.REV) + '\n').encode()
            if args[-3:-1] == ['status', '--porcelain']:
                return dirty
            if args[-3:] == ['ls-remote', 'origin', 'refs/heads/main']:
                return ((main or m.REV) + '\trefs/heads/main\n').encode()
            if args[-3:-1] == ['cat-file', 'blob']:
                return path.read_bytes() if blob is None else blob
            raise AssertionError(args)
        return calls, call

    def test_clean_checkout_of_the_planned_commit_accepted(self):
        calls, call = self.fake()
        with patch.object(m, 'call', call):
            git = m.check_source()
            m.check_operator(git)
        self.assertEqual(calls[-1], git + ['cat-file', 'blob', m.REV + ':scripts/sbc-stateful/qdrant-refresh.py'])

    def test_checkout_disagreeing_with_the_plan_refused(self):
        for kwargs, message in (({'head': '0' * 40}, 'Active source changed'),
                                ({'dirty': b' M backend/qdrant/Dockerfile\n'}, 'Active source is dirty'),
                                ({'main': '0' * 40}, 'Main changed')):
            calls, call = self.fake(**kwargs)
            with self.subTest(message=message), patch.object(m, 'call', call), self.assertRaisesRegex(RuntimeError, message):
                m.check_source()

    def test_operator_other_than_the_committed_copy_refused(self):
        for blob in (b'', path.read_bytes() + b'\n'):
            calls, call = self.fake(blob=blob)
            with self.subTest(size=len(blob)), patch.object(m, 'call', call), \
                    self.assertRaisesRegex(RuntimeError, 'not scripts/sbc-stateful/qdrant-refresh.py'):
                m.check_operator(m.check_source())

    def test_prepare_checks_operator_before_creating_the_run(self):
        events = []

        def stop(git):
            events.append('operator')
            raise RuntimeError('stop')

        with tempfile.TemporaryDirectory() as directory, \
                patch.object(m, 'ROOT', pathlib.Path(directory) / 'run'), \
                patch.object(m, 'check_ci', lambda: events.append('ci')), \
                patch.object(m, 'check_source', lambda: events.append('source') or ['git']), \
                patch.object(m, 'check_operator', stop):
            with self.assertRaisesRegex(RuntimeError, 'stop'):
                m.prepare(PLAN_BYTES)
            self.assertFalse((pathlib.Path(directory) / 'run').exists())
        self.assertEqual(events, ['ci', 'source', 'operator'])


class CiEvidenceTests(unittest.TestCase):
    JOBS = ['changes', 'runtime_validation', 'operations', 'images / images', 'images / packages', 'CI result']

    def evidence(self, **changes):
        value = {'databaseId': m.CI_RUN, 'headSha': m.REV, 'status': 'completed', 'conclusion': 'success',
                 'workflowName': 'Deploy DIVA Player', 'event': 'push',
                 'jobs': [{'name': name, 'conclusion': 'success'} for name in self.JOBS]}
        value.update(changes)
        return value

    def check(self, value):
        with tempfile.TemporaryDirectory() as directory:
            evidence = pathlib.Path(directory) / 'ci-approved.json'
            evidence.write_text(json.dumps(value))
            with patch.object(m, 'CI', evidence):
                m.check_ci()

    def test_full_push_or_manual_run_accepted(self):
        for event in ('push', 'workflow_dispatch'):
            value = self.evidence(event=event)
            value['jobs'].append({'name': 'notify_weekly', 'conclusion': 'skipped'})
            self.check(value)

    def test_other_run_refused(self):
        for changes in ({'databaseId': m.CI_RUN + 1}, {'headSha': '0' * 40}, {'status': 'in_progress'},
                        {'conclusion': 'failure'}, {'workflowName': 'Other'}, {'event': 'pull_request'}):
            with self.subTest(changes=changes), self.assertRaisesRegex(RuntimeError, 'Exact full CI evidence missing'):
                self.check(self.evidence(**changes))

    def test_failed_skipped_or_missing_job_refused(self):
        ok = [{'name': name, 'conclusion': 'success'} for name in self.JOBS]
        for jobs in ([{**job, 'conclusion': 'skipped'} if job['name'] == 'images / images' else job for job in ok], ok[1:],
                     ok + [{'name': 'deploy-cloudflare', 'conclusion': 'failure'}], []):
            with self.subTest(jobs=jobs), self.assertRaisesRegex(RuntimeError, 'Required CI jobs did not pass'):
                self.check(self.evidence(jobs=jobs))


class PackageChangeTests(unittest.TestCase):
    rows = EvidenceTests.rows

    def files(self, module, rows):
        value = {name: ('hash-' + name).encode() for name in module.SAME_EVIDENCE}
        value['runtime-packages.tsv'] = ('\n'.join(rows) + '\n').encode()
        return value

    def changed(self, *pairs):
        mapping = dict(pairs)
        return [mapping.get(row, row) for row in self.rows]

    def configure_two_changes(self):
        changes = [[OLD_LIBC, NEW_LIBC], [TZDATA_OLD, TZDATA_NEW]]
        self.addCleanup(m.configure, m.read_plan(PLAN_BYTES))
        self.addCleanup(build.configure, build.read_plan(json.dumps(BUILD_PLAN).encode()))
        m.configure(m.read_plan(plan_bytes(packageChanges=changes)))
        build.configure(build.read_plan(plan_bytes(BUILD_PLAN, packageChanges=changes)))

    def test_build_stage_accepts_only_the_planned_row(self):
        result = build.compare_evidence(self.files(build, self.rows), self.files(build, self.changed((OLD_LIBC, NEW_LIBC))))
        self.assertEqual(result['packages'], self.changed((OLD_LIBC, NEW_LIBC)))
        self.assertEqual(result['identical'], list(build.SAME_EVIDENCE))
        for rows in (self.rows, self.changed((OLD_LIBC, NEW_LIBC), (TZDATA_OLD, TZDATA_NEW))):
            with self.subTest(rows=rows), self.assertRaisesRegex(RuntimeError, 'differs beyond libc6'):
                build.compare_evidence(self.files(build, self.rows), self.files(build, rows))

    def test_two_planned_rows_must_both_change(self):
        self.configure_two_changes()
        both = self.changed((OLD_LIBC, NEW_LIBC), (TZDATA_OLD, TZDATA_NEW))
        for module in (m, build):
            with self.subTest(module=module.__name__):
                result = module.compare_evidence(self.files(module, self.rows), self.files(module, both))
                self.assertEqual(result if module is m else result['packages'], both)
                for rows in (self.changed((OLD_LIBC, NEW_LIBC)), self.changed((TZDATA_OLD, TZDATA_NEW)), self.rows):
                    with self.assertRaisesRegex(RuntimeError, 'differs beyond libc6, tzdata'):
                        module.compare_evidence(self.files(module, self.rows), self.files(module, rows))

    def test_planned_row_missing_from_production_refused(self):
        self.configure_two_changes()
        rows = [row for row in self.rows if row != TZDATA_OLD] + ['zlib1g\tzlib\t1:1.3\t1:1.3\tarm64']
        for module in (m, build):
            with self.subTest(module=module.__name__), self.assertRaisesRegex(RuntimeError, 'Production package inventory'):
                module.compare_evidence(self.files(module, rows), self.files(module, rows))

    def test_operator_and_build_stage_agree(self):
        self.assertEqual(m.SAME_EVIDENCE, build.SAME_EVIDENCE)
        self.assertEqual(m.STABLE, build.STABLE)
        self.assertEqual(m.NAME, build.CONTAINER)
        self.assertEqual(build.TAG.split(':')[0], m.STABLE.split(':')[0])


class BuildPlanTests(unittest.TestCase):
    def refused(self, data, message='Plan'):
        with self.assertRaisesRegex(RuntimeError, message):
            build.read_plan(data)

    def test_plan_of_2026_12_09_reproduces_its_constants(self):
        self.assertEqual(build.REV, '6fed27e606fdf56eddd1dd1d081a907522d6c892')
        self.assertEqual(build.STAGE.as_posix(), '/home/orangepi/.local/state/diva-player/qdrant-1.19.0-6fed27e')
        self.assertEqual(build.TAG, 'diva-player-qdrant:candidate-20261209-6fed27e')
        self.assertEqual(build.OLD_ID, 'sha256:76611679283a212bf8bfa6f40bb49caf7b8116382b5677abb8ccc46636b2ff46')
        self.assertEqual(build.DOCKERFILE_SHA, 'd332456de49df3188acb98412ff75ffbff516748781c3a5e01afecea76004cf9')
        self.assertEqual(build.PACKAGE_COUNT, 7)
        self.assertEqual(build.PACKAGE_CHANGES, {OLD_LIBC: NEW_LIBC})
        self.assertEqual(list(build.AUDIT_ARGS.items()), [
            ('DIVA_AUDIT_ARCH', 'aarch64'),
            ('DIVA_BUSYBOX_BINARY_SHA256', 'b6989432104031b25ad2633660a3b2f3f6db6caf46944b215df437e470823194'),
            ('DIVA_AUDIT_CONTRACT_SHA256', 'bc13751c605c7a51cd697aa92d25a703e78fdc20a08e8ee4ba2561998c2fe626'),
            ('DIVA_AUDIT_CONTRACT_HELPER_SHA256', 'c41c01c8478a8cfefe8b14045e6a36d7bf5d6db69e1c4968390277bfa8992531')])

    def test_malformed_build_plan_refused(self):
        for data in (b'', b'[]', b'\xff', json.dumps(BUILD_PLAN).encode()[:-1],
                     json.dumps(BUILD_PLAN).replace('"date"', '"kind": "x", "date"').encode()):
            with self.subTest(data=data[:40]):
                self.refused(data)
        self.refused(plan_bytes(BUILD_PLAN, candidate=PLAN['candidate']), 'Plan keys')
        self.refused(plan_bytes(BUILD_PLAN, kind='qdrant-refresh'), 'not a Qdrant build stage plan')
        self.refused(plan_bytes(BUILD_PLAN, commit='6fed27e'), 'commit')
        self.refused(plan_bytes(BUILD_PLAN, date='20261309'), 'date')
        self.refused(plan_bytes(BUILD_PLAN, production='sha256:' + 'A' * 64), 'production')
        self.refused(plan_bytes(BUILD_PLAN, dockerfileSha256='0' * 63), 'dockerfileSha256')
        self.refused(plan_bytes(BUILD_PLAN, packageCount=0), 'packageCount must')
        self.refused(plan_bytes(BUILD_PLAN, packageChanges=[[OLD_LIBC, OLD_LIBC]]), 'packageChanges')
        self.refused(plan_bytes(BUILD_PLAN, packageChanges=[]), 'packageChanges')

    def test_audit_values_must_be_named_hashes(self):
        audit = BUILD_PLAN['audit']
        for value in ({k: v for k, v in audit.items() if k != 'contractSha256'}, {**audit, 'arch': 'aarch64'},
                      {**audit, 'contractSha256': audit['contractSha256'][:63]},
                      {**audit, 'contractSha256': audit['contractSha256'].upper()},
                      {**audit, 'DIVA_AUDIT_CONTRACT_SHA256': audit['contractSha256']}, list(audit.values()), None):
            with self.subTest(audit=value):
                self.refused(plan_bytes(BUILD_PLAN, audit=value), 'audit')

    def test_no_release_values_left_in_code(self):
        for name in ('qdrant-refresh.py', 'qdrant-build-stage.py'):
            code = (SCRIPTS / 'sbc-stateful' / name).read_text(encoding='utf-8').split('"""', 2)[2]
            for value in ('6fed27e', '20261209', '48300520468', '87b953da', '76611679', 'd332456d', 'b6989432', 'bc13751c',
                          'c41c01c8', 'deb13u3', 'deb13u6'):
                with self.subTest(name=name, value=value):
                    self.assertFalse(value in code, value)


    def test_stateful_images_keep_the_classic_builder(self):
        with patch.dict(os.environ, {'DOCKER_BUILDKIT': '1'}):
            self.assertEqual(build.classic_builder_env()['DOCKER_BUILDKIT'], '0')
        code = (SCRIPTS / 'sbc-stateful' / 'qdrant-build-stage.py').read_text(encoding='utf-8')
        call = code[code.index("args = ['docker', 'build'"):]
        call = call[:call.index('image_id = ')]
        self.assertIn('env=classic_builder_env()', call)


if __name__ == '__main__':
    unittest.main()
