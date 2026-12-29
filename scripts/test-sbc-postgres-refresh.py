"""Checks for scripts/sbc-stateful/postgres-refresh.py and postgres-build-stage.py.

The cases of the 2026-12-09 run (test-stateful-refresh-e199ffe.py, pattern of the 2026-11-08 run tests) run
against the plan of that run. The plan cases check the inputs that replaced its constants.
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


path = pathlib.Path(os.environ.get('DIVA_OPERATOR_TEST_SOURCE', SCRIPTS / 'sbc-stateful/postgres-refresh.py'))
m = load_module('refresh', path)
build = load_module('postgres_build_stage', SCRIPTS / 'sbc-stateful/postgres-build-stage.py')

# The values of the 2026-12-09 run (stateful-refresh-20261209-e199ffe).
PLAN = {
    'kind': 'postgres-refresh',
    'commit': 'e199ffec9d65ca2e67ab1c3785ec611f4ef5317e',
    'date': '20261209',
    'ciRun': 48233892273,
    'ciEvidence': '/home/orangepi/.local/state/diva-player/web-release-e199ffe/ci-approved.json',
    'candidates': {'postgres': 'sha256:f03d093a2867b1deaec4c8c744c9db0a99ed5baa27b4dc41da46359905da0187',
                   'migrate': 'sha256:1a67900074639fb8fc1c0e39cd7df1463df4fee6b228cacf094d25893b19f8aa',
                   'gateway': 'sha256:3ccf3f6c64c2661384b514f1b118a2914cf110afd1f9bc25357a6546b9711ba8'},
    'packageCounts': {'postgres': 46, 'migrate': 24, 'gateway': 24},
    'source': {'df': '77c355eb446c6713d9710c2e0e201436afb2e0ded595ce2b361903e265183524',
               'schema': 'aa61209fedefacda3e6e8eefad7a13ee08302a86e59c3ca23ff9988d0a83cae2',
               'bundle': 'a1f77d230fcaf0459e545bcaa14ce15ee4d4b3da577dad20f9759a1e03a10431',
               'md': 'ddae3060026c1dfe64a3a2bff7b5c5d271ec9fe02a8c8414e6efc5417ab407c0'},
}
PLAN_BYTES = (json.dumps(PLAN, indent=2) + '\n').encode()
BUILD_PLAN = {
    'kind': 'postgres-build-stage',
    'commit': PLAN['commit'],
    'date': '20261209',
    'packageCounts': {'postgres': 46, 'migrate': 24, 'gateway': 24},
    'packages': {
        'postgres': {'busybox': '1.37.0-r31', 'busybox-binsh': '1.37.0-r31', 'ssl_client': '1.37.0-r31',
                     'libxml2': '2.13.9-r2', 'libcrypto3': '3.5.10-r0', 'libssl3': '3.5.10-r0', 'zlib': '1.4-r0'},
        'migrate': {'busybox': '1.37.0-r31', 'busybox-binsh': '1.37.0-r31', 'ssl_client': '1.37.0-r31',
                    'libcrypto3': '3.5.10-r0', 'libssl3': '3.5.10-r0', 'zlib': '1.4-r0'},
        'gateway': {'busybox': '1.37.0-r32', 'busybox-binsh': '1.37.0-r32', 'ssl_client': '1.37.0-r32',
                    'libcrypto3': '3.5.10-r0', 'libssl3': '3.5.10-r0', 'zlib': '1.3.2-r1'},
    },
}
m.configure(m.read_plan(PLAN_BYTES))
build.configure(build.read_plan(json.dumps(BUILD_PLAN).encode()))


def plan_bytes(base=PLAN, **changes):
    value = copy.deepcopy(base)
    value.update(changes)
    return json.dumps(value).encode()


def arm(config, **extra):
    return {'Config': config, 'Os': 'linux', 'Architecture': 'arm64', **extra}


class PayloadTests(unittest.TestCase):
    def setUp(self):
        self.old = {'Id': 'a' * 64, 'Image': 'sha256:old',
                    'Config': {'Image': 'tag', 'Hostname': 'old', 'Domainname': '', 'Env': ['SECRET=opaque'], 'User': '999',
                               'Entrypoint': ['entry'], 'Cmd': ['server'], 'Labels': {'com.docker.compose.service': 'api_gateway'}},
                    'HostConfig': {'Binds': ['production:/var/lib/postgresql/data:rw'], 'Memory': 123, 'CapDrop': ['ALL'],
                                   'PortBindings': {'5000/tcp': [{'HostPort': '5000'}]}, 'RestartPolicy': {'Name': 'unless-stopped'}},
                    'Mounts': [{'Name': 'production'}],
                    'NetworkSettings': {'Networks': {'backend_default': {'Aliases': ['api_gateway', 'vocadb_api_gateway', 'a' * 12],
                                                                         'IPAddress': '172.18.0.3'}}},
                    'State': {'StartedAt': 'before'}}

    def test_mounts_resources_ports_and_secrets_preserved(self):
        new = m.payload(self.old, 'sha256:new')
        self.assertEqual(new['HostConfig'], self.old['HostConfig'])
        self.assertEqual(new['Env'], ['SECRET=opaque'])

    def test_original_not_mutated(self):
        original = copy.deepcopy(self.old)
        m.payload(self.old, 'sha256:new', {'org.opencontainers.image.revision': m.REV})
        self.assertEqual(self.old, original)

    def test_only_identity_and_image_labels_change(self):
        new = m.payload(self.old, 'sha256:new', {'org.opencontainers.image.revision': m.REV})
        self.assertEqual(new['Image'], 'sha256:new')
        self.assertEqual(new['Labels'], {'com.docker.compose.service': 'api_gateway', 'com.docker.compose.image': 'sha256:new',
                                         'org.opencontainers.image.revision': m.REV})
        self.assertEqual(new['Hostname'], '')

    def test_upstream_address_and_aliases_preserved(self):
        new = m.payload(self.old, 'sha256:new')
        self.assertEqual(new['NetworkingConfig'], {'EndpointsConfig': {'backend_default': {
            'Aliases': ['api_gateway', 'vocadb_api_gateway'], 'IPAMConfig': {'IPv4Address': '172.18.0.3'}}}})

    def test_baseline_ignores_health_timestamps(self):
        other = copy.deepcopy(self.old)
        other['State']['Health'] = {'Status': 'healthy'}
        self.assertEqual(m.baseline(self.old), m.baseline(other))


class CompatibilityTests(unittest.TestCase):
    def postgres(self, **labels):
        base = {'com.diva.postgres.' + k: v for k, v in {
            'pg-major': '16', 'pg-version': '16.16', 'pgvector-version': '0.8.6', 'pgvector-commit': 'c',
            'runtime-contract': 'alpine-root-init-su-exec-uid999-v1', 'base-digest': 'sha256:b'}.items()}
        base.update(labels)
        return {'Env': ['PG_VERSION=16.16'], 'Cmd': ['postgres'], 'Labels': base}

    def migrate(self, **config):
        value = {'Env': ['HOME=/tmp'], 'User': '65534:65534', 'Entrypoint': ['psql'], 'Labels': {
            'com.diva.postgres-migrate.pg-major': '16', 'com.diva.postgres-migrate.pg-version': '16.16',
            'com.diva.postgres-migrate.runtime-contract': 'rootless-readonly-psql-client-v1',
            'com.diva.postgres-migrate.base-digest': 'sha256:a'}}
        value.update(config)
        return value

    def test_same_version_postgres_is_compatible(self):
        m.compatible(arm(self.postgres()), arm(self.postgres(**{'com.diva.postgres.build-timestamp': 'new'})), 'postgres')

    def test_reject_postgres_version_change(self):
        with self.assertRaises(RuntimeError):
            m.compatible(arm(self.postgres()), arm(self.postgres(**{'com.diva.postgres.pg-version': '16.17'})), 'postgres')

    def test_reject_postgres_base_change(self):
        with self.assertRaises(RuntimeError):
            m.compatible(arm(self.postgres()), arm(self.postgres(**{'com.diva.postgres.base-digest': 'sha256:other'})), 'postgres')

    def test_reject_architecture(self):
        new = arm({'Env': []})
        new['Architecture'] = 'amd64'
        with self.assertRaises(RuntimeError):
            m.compatible(arm({'Env': []}), new, 'gateway')

    def test_reject_default_environment(self):
        with self.assertRaises(RuntimeError):
            m.compatible(arm({'Env': ['x=1']}), arm({'Env': ['x=2']}), 'gateway')

    def test_reject_default_command(self):
        with self.assertRaises(RuntimeError):
            m.compatible(arm({'Cmd': ['old']}), arm({'Cmd': ['other']}), 'gateway')

    def test_unlabelled_gateway_accepts_revision_label(self):
        m.compatible(arm({'Cmd': ['haproxy']}), arm({'Cmd': ['haproxy'], 'Labels': {'org.opencontainers.image.revision': m.REV}}), 'gateway')

    def test_same_migration_client_is_compatible(self):
        m.compatible(arm(self.migrate()), arm(self.migrate()), 'migrate')

    def test_reject_migration_client_user(self):
        with self.assertRaises(RuntimeError):
            m.compatible(arm(self.migrate()), arm(self.migrate(User='0')), 'migrate')

    def test_reject_unknown_service(self):
        with self.assertRaises(RuntimeError):
            m.compatible(arm({}), arm({}), 'qdrant')


class ContractTests(unittest.TestCase):
    keys = ['schema', 'status', 'run', 'qdrant_stable_tag', 'qdrant_image_id', 'qdrant_source_commit', 'qdrant_dockerfile_sha256',
            'postgres_image_reference', 'postgres_image_id', 'postgres_migrate_image_reference', 'postgres_migrate_image_id',
            'qdrant_image_scan_receipt_sha256', 'qdrant_audit_image_scan_receipt_sha256', 'postgres_image_scan_receipt_sha256',
            'postgres_migrate_image_scan_receipt_sha256', 'postgres_dockerfile_sha256', 'postgres_schema_sha256',
            'postgres_source_bundle_sha256', 'postgres_migrate_dockerfile_sha256', 'stateful_compose_projection_sha256',
            'promotion_manifest_sha256', 'player_commit', 'pipeline_commit']

    def setUp(self):
        self.fields = {key: 'old-' + key for key in self.keys}
        self.prepared = {'images': {'postgres': 'sha256:pg', 'migrate': 'sha256:mig', 'gateway': 'sha256:gw'},
                         'receipts': {'postgres': 'r-pg', 'migrate': 'r-mig', 'gateway': 'r-gw'},
                         'df': 'df', 'schema': 'schema', 'bundle': 'bundle', 'md': 'md'}

    def test_order_and_unrelated_fields_are_preserved(self):
        result = m.updated_contract(self.fields, self.prepared, 'promotion')
        self.assertEqual(list(result), self.keys)
        changed = {k for k in self.keys if result[k] != self.fields[k]}
        self.assertEqual(changed, set(m.CONTRACT_UPDATES))
        self.assertEqual(result['player_commit'], m.REV)
        self.assertEqual(result['postgres_migrate_image_id'], 'sha256:mig')
        self.assertEqual(result['stateful_compose_projection_sha256'], 'old-stateful_compose_projection_sha256')
        self.assertEqual(m.parse_contract(m.encode_contract(result).decode()), result)

    def test_missing_key_is_rejected(self):
        del self.fields['player_commit']
        with self.assertRaises(RuntimeError):
            m.updated_contract(self.fields, self.prepared, 'promotion')

    def test_duplicate_contract_key_is_rejected(self):
        with self.assertRaises(RuntimeError):
            m.parse_contract('status=completed\nstatus=failed\n')


class EnvironmentTests(unittest.TestCase):
    def test_absent_overrides_are_allowed(self):
        self.assertEqual(m.env_images(b'POSTGRES_PASSWORD=x\n'), {})

    def test_stable_overrides_are_allowed(self):
        content = f'DIVA_POSTGRES_IMAGE={m.PG}\nDIVA_POSTGRES_MIGRATE_IMAGE={m.MIGRATE}\n'.encode()
        self.assertEqual(m.env_images(content), {'DIVA_POSTGRES_IMAGE': m.PG, 'DIVA_POSTGRES_MIGRATE_IMAGE': m.MIGRATE})

    def test_other_reference_is_rejected(self):
        with self.assertRaises(RuntimeError):
            m.env_images(b'DIVA_POSTGRES_IMAGE=diva-player-postgres:candidate\n')

    def test_duplicate_override_is_rejected(self):
        with self.assertRaises(RuntimeError):
            m.env_images(f'DIVA_GATEWAY_IMAGE={m.GW}\nexport DIVA_GATEWAY_IMAGE={m.GW}\n'.encode())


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

    def receipts(self, sha):
        for component in m.CANDIDATES:
            (m.ROOT / (component + '-receipt.json')).write_text(json.dumps({'database': {'dbSha256': sha, 'dbSize': len(self.payload)}}))

    def test_matching_payload_is_preserved_as_gzip(self):
        self.receipts(hashlib.sha256(self.payload).hexdigest())
        result = m.compact_scan_db()
        self.assertFalse((m.ROOT / 'scan-cache/db/trivy.db').exists())
        self.assertEqual(gzip.decompress((m.ROOT / 'scan-cache/db/trivy.db.gz').read_bytes()), self.payload)
        self.assertEqual(result['payloadSha256'], hashlib.sha256(self.payload).hexdigest())
        self.assertEqual(m.compact_scan_db(), result)

    def test_mismatch_keeps_raw_database(self):
        self.receipts('0' * 64)
        with self.assertRaises(RuntimeError):
            m.compact_scan_db()
        self.assertEqual((m.ROOT / 'scan-cache/db/trivy.db').read_bytes(), self.payload)
        self.assertFalse((m.ROOT / 'scan-cache/db/trivy.db.gz').exists())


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

    def test_foreign_directory_mode_is_rejected(self):
        p = self.existing('stateful-hardening.lock')
        p.chmod(0o755)
        with self.assertRaises(RuntimeError):
            with m.maintenance_locks(self.ctl):
                pass
        self.assertTrue(p.is_dir())

    def test_live_pid_from_this_boot_is_rejected(self):
        p = self.existing('deploy.lock', pid=str(os.getpid()), boot=m.boot_id())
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
        from unittest.mock import patch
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


class GateTests(unittest.TestCase):
    def setUp(self):
        from unittest.mock import patch
        self.sleep = patch.object(m.time, 'sleep', lambda seconds: None)
        self.sleep.start()

    def tearDown(self):
        self.sleep.stop()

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
        self.assertEqual(ctl.state['phase'], 'prepared')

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


class FailureTests(unittest.TestCase):
    def run_failure(self, ctl, released):
        from unittest.mock import patch
        with patch.object(m, 'recover') as recover:
            m.after_apply_failure(ctl, released, {'postgres': 'sha256:new'}, {'before': True})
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

    def test_failed_release_rolls_back(self):
        ctl = FakeController(phase='publishing-contract', held='own-token')
        recover = self.run_failure(ctl, False)
        self.assertTrue(recover.called)
        self.assertEqual(ctl.state['phase'], 'recovery-required')

    def test_unknown_gate_state_rolls_back(self):
        ctl = FakeController(phase='publishing-contract', held=RuntimeError('no answer'))
        self.assertTrue(self.run_failure(ctl, False).called)

    def test_failure_before_publication_rolls_back(self):
        ctl = FakeController(phase='gateway-running')
        recover = self.run_failure(ctl, False)
        self.assertTrue(recover.called)
        self.assertNotIn(('query',), ctl.calls)


class RecoverRefusalTests(unittest.TestCase):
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
        m.reserved_names_free({'vocadb_postgres': {}, 'vocadb_api_gateway': {}})
        for name in ('vocadb_postgres_rollback_' + m.SUFFIX, 'vocadb_api_gateway_failed_' + m.SUFFIX):
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                m.reserved_names_free({'vocadb_postgres': {}, name: {}})


@unittest.skipUnless(os.name == 'posix', 'Linux controller contract')
class HealthWaitTests(unittest.TestCase):
    def probe(self, budget):
        source = SCRIPTS / 'sbc-postgres-cutover.py'
        cut_spec = importlib.util.spec_from_file_location('cutover_wait_test', source)
        cut = importlib.util.module_from_spec(cut_spec)
        cut_spec.loader.exec_module(cut)
        clock = types.SimpleNamespace(value=0)
        with tempfile.TemporaryDirectory() as directory:
            ctl = cut.Controller(directory)
            ctl.rollback_mode = True
            ctl.state = {'apiReadyBudgetSeconds': budget}
            ctl.inspect = lambda name: {'State': {'Running': True, 'Health': {'Status': 'healthy'}}}

            def get(base, path):
                return {'status': 'ready' if path == '/api/ready' else ('ok' if clock.value >= 300 else 'degraded')}

            def sleep(seconds):
                clock.value += seconds

            with patch.object(cut.time, 'monotonic', lambda: clock.value), patch.object(cut.time, 'sleep', sleep), \
                    patch.object(cut.VERIFY, '_api_get', get), patch.object(cut.VERIFY, '_api_smoke') as smoke:
                ctl.api_ready()
                self.assertTrue(smoke.called)
                self.assertGreaterEqual(clock.value, 300)

    def test_150_second_budget_reproduces_failure(self):
        with self.assertRaisesRegex(RuntimeError, 'fresh API readiness and health did not recover'):
            self.probe(150)

    def test_360_second_budget_waits_for_five_minute_snapshot(self):
        self.probe(360)


class PlanTests(unittest.TestCase):
    def refused(self, data, message=None):
        with self.assertRaisesRegex(RuntimeError, message or 'Plan'):
            m.read_plan(data)

    def test_plan_of_2026_12_09_reproduces_its_constants(self):
        self.assertEqual(m.REV, 'e199ffec9d65ca2e67ab1c3785ec611f4ef5317e')
        self.assertEqual(m.ROOT.as_posix(), '/var/lib/diva-player-deploy/stateful-refresh-20261209-e199ffe')
        self.assertEqual(m.CI.as_posix(), '/home/orangepi/.local/state/diva-player/web-release-e199ffe/ci-approved.json')
        self.assertEqual(m.CI_RUN, 48233892273)
        self.assertEqual(m.SUFFIX, '20261209_e199ffe')
        self.assertEqual(m.ROLLBACK, {'postgres': 'diva-player-postgres:rollback-20261209-e199ffe',
                                      'migrate': 'diva-player-postgres-migrate:rollback-20261209-e199ffe',
                                      'gateway': 'diva-player-api-gateway:rollback-20261209-e199ffe'})
        self.assertEqual(m.CANDIDATES, {
            'postgres': ('pgvector-runtime', 46, 'sha256:f03d093a2867b1deaec4c8c744c9db0a99ed5baa27b4dc41da46359905da0187'),
            'migrate': ('postgres-migrate-helper', 24, 'sha256:1a67900074639fb8fc1c0e39cd7df1463df4fee6b228cacf094d25893b19f8aa'),
            'gateway': ('gateway', 24, 'sha256:3ccf3f6c64c2661384b514f1b118a2914cf110afd1f9bc25357a6546b9711ba8')})
        self.assertEqual(m.SOURCE, PLAN['source'])

    def test_operator_path_names_this_file(self):
        self.assertEqual((SCRIPTS.parent / m.OPERATOR).resolve(), (SCRIPTS / 'sbc-stateful/postgres-refresh.py').resolve())
        self.assertIn(m.OPERATOR, m.__doc__)

    def test_owner_command_checks_operator_and_plan_before_prepare(self):
        command = [line.strip() for line in m.__doc__.splitlines() if line.strip().startswith('ssh -t diva-sbc')]
        self.assertEqual(len(command), 1)
        steps = command[0].split('; ')
        self.assertEqual(steps[0], "ssh -t diva-sbc 'sudo sh -c ''set -e")
        self.assertEqual(sum('sha256sum -c -' in step for step in steps), 2)
        order = [next(i for i, step in enumerate(steps) if key in step)
                 for key in ('$d/operator.py | sha256sum', '$d/plan.json | sha256sum', 'operator.py prepare $d/plan.json',
                             'cd /var/lib/diva-player-deploy/stateful-refresh-<DATE>-<REV7>', 'operator.py apply',
                             'operator.py verify')]
        self.assertEqual(order, sorted(order))

    def test_configure_names_follow_the_plan(self):
        self.addCleanup(m.configure, m.read_plan(PLAN_BYTES))
        m.configure(m.read_plan(plan_bytes(commit='0123456789abcdef0123456789abcdef01234567', date='20270115')))
        self.assertEqual(m.ROOT.as_posix(), '/var/lib/diva-player-deploy/stateful-refresh-20270115-0123456')
        self.assertEqual(m.SUFFIX, '20270115_0123456')
        self.assertEqual(m.ROLLBACK['postgres'], 'diva-player-postgres:rollback-20270115-0123456')

    def test_malformed_files_refused(self):
        for data in (b'', b'{', b'[]', b'"plan"', b'null', PLAN_BYTES[:-3], b'\xff' + PLAN_BYTES,
                     b'\xef\xbb\xbf' + PLAN_BYTES, PLAN_BYTES.replace(b'{', b'{"kind": "postgres-refresh", ', 1),
                     PLAN_BYTES + b' ' * 65536):
            with self.subTest(data=data[:40]):
                self.refused(data)
        with self.assertRaises(RuntimeError):
            m.read_plan(PLAN_BYTES.decode())

    def test_non_finite_numbers_refused(self):
        for constant in ('NaN', 'Infinity', '-Infinity'):
            with self.subTest(constant=constant):
                self.refused(json.dumps(PLAN).replace('48233892273', constant).encode())

    def test_keys_must_match_exactly(self):
        for key in PLAN:
            with self.subTest(missing=key):
                value = copy.deepcopy(PLAN)
                del value[key]
                self.refused(json.dumps(value).encode(), 'Plan keys')
        self.refused(plan_bytes(extra=1), 'Plan keys')

    def test_wrong_kind_refused(self):
        for kind in ('qdrant-refresh', 'postgres-build-stage', 'Postgres-Refresh', '', None):
            with self.subTest(kind=kind):
                self.refused(plan_bytes(kind=kind), 'not a PostgreSQL refresh plan')

    def test_commit_must_be_full_lowercase_hex(self):
        for commit in ('e199ffe', PLAN['commit'].upper(), PLAN['commit'] + '0', PLAN['commit'][:39] + 'g',
                       ' ' + PLAN['commit'][1:], PLAN['commit'] + '\n', 1, None):
            with self.subTest(commit=commit):
                self.refused(plan_bytes(commit=commit), 'commit')

    def test_date_must_be_a_calendar_day(self):
        for date in ('2026129', '2026-12-09', '20261332', '20260229', '202612090', '２０２６１２０９', 20261209, None):
            with self.subTest(date=date):
                self.refused(plan_bytes(date=date), 'date')

    def test_ci_run_must_be_a_positive_integer(self):
        for run in ('48233892273', 0, -1, True, 1.5, None):
            with self.subTest(run=run):
                self.refused(plan_bytes(ciRun=run), 'ciRun')

    def test_ci_evidence_must_be_a_json_file_in_the_state_directory(self):
        for value in ('ci-approved.json', 'home/orangepi/.local/state/diva-player/x/ci-approved.json',
                      '/home/orangepi/.local/state/diva-player/../../../../root/ci.json',
                      '/home/orangepi/.local/state/diva-player/x/../ci-approved.json',
                      '/home/orangepi/.local/state/diva-player/x/./ci-approved.json',
                      '//home/orangepi/.local/state/diva-player/x/ci-approved.json',
                      '/home/orangepi/.local/state/diva-player//ci-approved.json',
                      '/home/orangepi/.local/state/diva-player/x/ci-approved.txt',
                      '/home/orangepi/.local/state/diva-player/x/ci-approved.json/',
                      '/home/orangepi/.local/state/diva-player.json', '/tmp/ci-approved.json',
                      '/home/orangepi/.local/state/diva-player/x/ci\0.json', 1, None):
            with self.subTest(value=value):
                self.refused(plan_bytes(ciEvidence=value), 'ciEvidence')

    def test_candidates_must_be_three_distinct_image_ids(self):
        good = PLAN['candidates']
        for candidates in ({k: v for k, v in good.items() if k != 'gateway'}, {**good, 'qdrant': good['postgres']},
                           {**good, 'gateway': good['gateway'][7:]}, {**good, 'gateway': 'diva-player-api-gateway:local'},
                           {**good, 'gateway': good['gateway'].upper().replace('SHA256', 'sha256')},
                           {**good, 'gateway': good['gateway'] + '0'}, {**good, 'gateway': None}, list(good.values()), None):
            with self.subTest(candidates=candidates):
                self.refused(plan_bytes(candidates=candidates), 'candidates')
        self.refused(plan_bytes(candidates={**good, 'gateway': good['postgres']}), 'different images')

    def test_package_counts_must_be_positive_integers(self):
        good = PLAN['packageCounts']
        for counts in ({**good, 'migrate': 0}, {**good, 'migrate': '24'}, {**good, 'migrate': True},
                       {**good, 'migrate': 24.0}, {k: v for k, v in good.items() if k != 'migrate'}, [46, 24, 24]):
            with self.subTest(counts=counts):
                self.refused(plan_bytes(packageCounts=counts), 'packageCounts')

    def test_source_must_be_four_hashes(self):
        good = PLAN['source']
        for source in ({k: v for k, v in good.items() if k != 'md'}, {**good, 'extra': good['md']},
                       {**good, 'md': good['md'][:63]}, {**good, 'md': 'sha256:' + good['md']},
                       {**good, 'md': good['md'].upper()}, None):
            with self.subTest(source=source):
                self.refused(plan_bytes(source=source), 'source')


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
        self.assertEqual(m.ROOT.name, 'stateful-refresh-20270115-e199ffe')

    def test_prepare_needs_a_plan(self):
        with self.assertRaisesRegex(RuntimeError, 'prepare needs the plan file'):
            m.start('prepare', None, __file__)

    def test_prepare_refuses_an_invalid_plan(self):
        plan = self.deploy / 'plan.json'
        plan.write_bytes(plan_bytes(commit='e199ffe'))
        with self.assertRaisesRegex(RuntimeError, 'commit'):
            m.start('prepare', str(plan), __file__)

    def test_other_actions_take_no_plan_argument(self):
        for action in ('apply', 'verify', 'recover', 'rescan'):
            with self.subTest(action=action), self.assertRaisesRegex(RuntimeError, 'pass no plan file'):
                m.start(action, 'plan.json', __file__)

    def test_other_actions_read_the_frozen_plan_in_their_run_directory(self):
        operator = self.frozen('stateful-refresh-20261209-e199ffe')
        with patch.object(m, 'DEPLOY', self.deploy):
            for action in ('apply', 'verify', 'recover', 'rescan'):
                with self.subTest(action=action):
                    self.assertIsNone(m.start(action, None, str(operator)))
                    self.assertEqual(m.ROOT, self.deploy / 'stateful-refresh-20261209-e199ffe')
                    self.assertEqual(m.CI_RUN, 48233892273)

    def test_missing_frozen_plan_refused(self):
        directory = self.deploy / 'stateful-refresh-20261209-e199ffe'
        directory.mkdir()
        with patch.object(m, 'DEPLOY', self.deploy), self.assertRaisesRegex(RuntimeError, 'No frozen plan'):
            m.start('apply', None, str(directory / 'operator.py'))

    def test_frozen_copy_runs_only_from_its_run_directory(self):
        operator = self.frozen('copy-elsewhere')
        with patch.object(m, 'DEPLOY', self.deploy), self.assertRaisesRegex(RuntimeError, 'Run apply from the frozen'):
            m.start('apply', None, str(operator))

    def test_frozen_plan_of_another_run_refused(self):
        operator = self.frozen('stateful-refresh-20261209-e199ffe', plan_bytes(date='20261210'))
        with patch.object(m, 'DEPLOY', self.deploy), self.assertRaisesRegex(RuntimeError, 'Run verify from the frozen'):
            m.start('verify', None, str(operator))

    def test_invalid_frozen_plan_refused(self):
        operator = self.frozen('stateful-refresh-20261209-e199ffe', plan_bytes(kind='qdrant-refresh'))
        with patch.object(m, 'DEPLOY', self.deploy), self.assertRaisesRegex(RuntimeError, 'not a PostgreSQL refresh plan'):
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
        self.assertEqual(git, ['runuser', '-u', 'orangepi', '--', 'git', '-C', str(m.PLAYER)])
        self.assertEqual(calls[-1], git + ['cat-file', 'blob', m.REV + ':scripts/sbc-stateful/postgres-refresh.py'])

    def test_checkout_on_another_commit_refused(self):
        calls, call = self.fake(head='0' * 40)
        with patch.object(m, 'call', call), self.assertRaisesRegex(RuntimeError, 'Active source changed'):
            m.check_source()

    def test_dirty_checkout_refused(self):
        calls, call = self.fake(dirty=b' M backend/database/Dockerfile.pgvector\n')
        with patch.object(m, 'call', call), self.assertRaisesRegex(RuntimeError, 'Active source is dirty'):
            m.check_source()

    def test_moved_main_refused(self):
        calls, call = self.fake(main='0' * 40)
        with patch.object(m, 'call', call), self.assertRaisesRegex(RuntimeError, 'Main changed'):
            m.check_source()

    def test_operator_other_than_the_committed_copy_refused(self):
        for blob in (b'', path.read_bytes() + b'\n', path.read_bytes().replace(b'\n', b'\r\n')):
            calls, call = self.fake(blob=blob)
            with self.subTest(size=len(blob)), patch.object(m, 'call', call), \
                    self.assertRaisesRegex(RuntimeError, 'not scripts/sbc-stateful/postgres-refresh.py'):
                m.check_operator(m.check_source())

    def test_prepare_checks_operator_before_creating_the_run(self):
        events = []
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(m, 'ROOT', pathlib.Path(directory) / 'run'), \
                patch.object(m, 'check_ci', lambda: events.append('ci')), \
                patch.object(m, 'check_source', lambda: events.append('source') or ['git']), \
                patch.object(m, 'check_operator', lambda git: events.append('operator') or self.fail_now()):
            with self.assertRaisesRegex(RuntimeError, 'stop'):
                m.prepare(PLAN_BYTES)
            self.assertFalse((pathlib.Path(directory) / 'run').exists())
        self.assertEqual(events, ['ci', 'source', 'operator'])

    def fail_now(self):
        raise RuntimeError('stop')


class CiEvidenceTests(unittest.TestCase):
    JOBS = ['changes', 'runtime_validation', 'operations', 'images / images', 'images / packages', 'CI result']

    def evidence(self, jobs=None, **changes):
        value = {'databaseId': m.CI_RUN, 'headSha': m.REV, 'status': 'completed', 'conclusion': 'success',
                 'workflowName': 'Deploy DIVA Player', 'event': 'push',
                 'jobs': [{'name': name, 'conclusion': 'success'} for name in (jobs or self.JOBS)]}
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
        for changes in ({'databaseId': m.CI_RUN + 1}, {'databaseId': str(m.CI_RUN)}, {'headSha': '0' * 40},
                        {'status': 'in_progress'}, {'conclusion': 'failure'}, {'workflowName': 'Other'},
                        {'event': 'pull_request'}, {'event': 'schedule'}):
            with self.subTest(changes=changes), self.assertRaisesRegex(RuntimeError, 'Exact full CI evidence missing'):
                self.check(self.evidence(**changes))

    def test_failed_skipped_or_missing_job_refused(self):
        for jobs in ([{'name': name, 'conclusion': 'skipped' if name == 'images / images' else 'success'} for name in self.JOBS],
                     [{'name': name, 'conclusion': 'failure' if name == 'changes' else 'success'} for name in self.JOBS],
                     [{'name': name, 'conclusion': 'success'} for name in self.JOBS if name != 'operations'],
                     [{'name': name, 'conclusion': 'success'} for name in self.JOBS] + [{'name': 'deploy-cloudflare', 'conclusion': 'failure'}],
                     [{'name': name, 'conclusion': 'success'} for name in self.JOBS] + [{'name': 'extra', 'conclusion': None}],
                     []):
            value = self.evidence()
            value['jobs'] = jobs
            with self.subTest(jobs=jobs), self.assertRaisesRegex(RuntimeError, 'Required CI jobs did not pass'):
                self.check(value)


class BuildPlanTests(unittest.TestCase):
    def refused(self, data, message='Plan'):
        with self.assertRaisesRegex(RuntimeError, message):
            build.read_plan(data)

    def test_plan_of_2026_12_09_reproduces_its_constants(self):
        self.assertEqual(build.REV, 'e199ffec9d65ca2e67ab1c3785ec611f4ef5317e')
        self.assertEqual(build.STAGE.as_posix(), '/home/orangepi/.local/state/diva-player/postgres-16.16-e199ffe')
        self.assertEqual(build.COMPONENTS, {
            'postgres': ('pgvector-runtime', 46, 'diva-player-postgres:candidate-20261209-e199ffe',
                         'backend/database/Dockerfile.pgvector', 'backend/database'),
            'migrate': ('postgres-migrate-helper', 24, 'diva-player-postgres-migrate:candidate-20261209-e199ffe',
                        'backend/database/Dockerfile.migrate', 'backend/database'),
            'gateway': ('gateway', 24, 'diva-player-api-gateway:candidate-20261209-e199ffe',
                        'backend/api-gateway/Dockerfile', 'backend/api-gateway')})
        self.assertEqual(build.PACKAGES, BUILD_PLAN['packages'])
        self.assertEqual(list(build.PACKAGES['postgres']), list(BUILD_PLAN['packages']['postgres']))

    def test_candidates_carry_the_services_of_the_operator(self):
        self.assertEqual({k: v[0] for k, v in build.COMPONENTS.items()}, m.SERVICES)
        self.assertEqual({k: v[2].split(':')[0] for k, v in build.COMPONENTS.items()},
                         {k: v.split(':')[0] for k, v in m.STABLE.items()})

    def test_malformed_build_plan_refused(self):
        for data in (b'', b'[]', b'\xff', json.dumps(BUILD_PLAN).encode()[:-1],
                     json.dumps(BUILD_PLAN).replace('"date"', '"kind": "x", "date"').encode()):
            with self.subTest(data=data[:40]):
                self.refused(data)
        self.refused(plan_bytes(BUILD_PLAN, extra=1), 'Plan keys')
        self.refused(plan_bytes(BUILD_PLAN, kind='postgres-refresh'), 'not a PostgreSQL build stage plan')
        self.refused(plan_bytes(BUILD_PLAN, commit='e199ffe'), 'commit')
        self.refused(plan_bytes(BUILD_PLAN, date='2026-12-09'), 'date')

    def test_components_must_match(self):
        counts = BUILD_PLAN['packageCounts']
        packages = BUILD_PLAN['packages']
        self.refused(plan_bytes(BUILD_PLAN, packageCounts={k: v for k, v in counts.items() if k != 'gateway'}), 'packageCounts')
        self.refused(plan_bytes(BUILD_PLAN, packages={**packages, 'qdrant': {}}), 'packages')
        for value in (0, -1, '24', True):
            with self.subTest(count=value):
                self.refused(plan_bytes(BUILD_PLAN, packageCounts={**counts, 'gateway': value}), 'packageCounts.gateway')

    def test_packages_must_be_exact_alpine_versions(self):
        packages = BUILD_PLAN['packages']
        for gateway in ({}, [], {'busybox': '1.37.0'}, {'busybox': '1.37.0-r'}, {'busybox': 'v1.37.0-r32'},
                        {'busybox': '>=1.37.0-r32'}, {'Busybox': '1.37.0-r32'}, {'busy box': '1.37.0-r32'},
                        {'busybox': 1}, {'busybox': '1.37.0-r32\n'},
                        {str(i): '1.0-r0' for i in range(25)}):
            with self.subTest(gateway=gateway):
                self.refused(plan_bytes(BUILD_PLAN, packages={**packages, 'gateway': gateway}), 'packages.gateway')

    def test_no_release_values_left_in_code(self):
        for name in ('postgres-refresh.py', 'postgres-build-stage.py'):
            code = (SCRIPTS / 'sbc-stateful' / name).read_text(encoding='utf-8').split('"""', 2)[2]
            for value in ('e199ffe', '20261209', '48233892273', 'f03d093a', '1a679000', '3ccf3f6c', '77c355eb', 'aa61209f',
                          'a1f77d23', 'ddae3060', '3.5.10-r0', '2.13.9-r2', '1.3.2-r1'):
                with self.subTest(name=name, value=value):
                    self.assertFalse(value in code, value)


    def test_postgres_and_migrate_keep_the_classic_builder_and_gateway_uses_buildkit(self):
        with patch.dict(os.environ, {'DOCKER_BUILDKIT': '1'}):
            self.assertEqual(build.builder_env('postgres')['DOCKER_BUILDKIT'], '0')
            self.assertEqual(build.builder_env('migrate')['DOCKER_BUILDKIT'], '0')
        with patch.dict(os.environ, {'DOCKER_BUILDKIT': '0', 'BUILDX_NO_DEFAULT_ATTESTATIONS': '0'}):
            gateway = build.builder_env('gateway')
        self.assertEqual((gateway['DOCKER_BUILDKIT'], gateway['BUILDX_NO_DEFAULT_ATTESTATIONS']), ('1', '1'))

    def run_build(self, component, written, inspected, metadata=None):
        calls = []

        def fake_run(args, **kwargs):
            calls.append((args, kwargs['env']))
            pathlib.Path(args[args.index('--iidfile') + 1]).write_text(written + '\n')
            if metadata is not None:
                pathlib.Path(args[args.index('--metadata-file') + 1]).write_text(json.dumps(metadata))
        with tempfile.TemporaryDirectory() as temp:
            components = {component: (component, 1, 'candidate:' + component, 'Dockerfile', '.')}
            with patch.object(build, 'STAGE', pathlib.Path(temp)), patch.object(build, 'REV', 'a' * 40), \
                    patch.object(build, 'COMPONENTS', components), patch.object(build.subprocess, 'run', fake_run), \
                    patch.object(build, 'image', lambda reference: {'Id': inspected}):
                return build.build(component, 'd' * 64, 'e' * 64, 'f' * 64, '0' * 64), calls

    def test_gateway_tag_binds_a_digest_its_own_buildkit_build_reported(self):
        config, manifest = 'sha256:' + '1' * 64, 'sha256:' + '2' * 64
        metadata = {'containerimage.digest': manifest, 'containerimage.config.digest': config}
        image_id, calls = self.run_build('gateway', config, manifest, metadata)
        self.assertEqual(image_id, manifest)
        args, env = calls[0]
        self.assertIn('--metadata-file', args)
        self.assertEqual(env['DOCKER_BUILDKIT'], '1')
        with self.assertRaisesRegex(RuntimeError, 'does not bind the built image'):
            self.run_build('gateway', config, 'sha256:' + '3' * 64, metadata)

    def test_postgres_tag_must_be_the_classic_builds_image_id(self):
        built = 'sha256:' + '4' * 64
        image_id, calls = self.run_build('postgres', built, built)
        self.assertEqual(image_id, built)
        args, env = calls[0]
        self.assertNotIn('--metadata-file', args)
        self.assertEqual(env['DOCKER_BUILDKIT'], '0')
        with self.assertRaisesRegex(RuntimeError, 'does not bind the built image'):
            self.run_build('postgres', built, 'sha256:' + '5' * 64)


if __name__ == '__main__':
    unittest.main()
