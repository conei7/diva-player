#!/usr/bin/env python3
"""Same-version PostgreSQL, migration client and gateway refresh on the SBC (root operator).

First run on 2026-12-09 for player e199ffe (run stateful-refresh-20261209-e199ffe). Based on the
completed 2026-11-08 r4 gateway/PostgreSQL refresh and the 2026-11-18 PostgreSQL/migration client
promotion. PostgreSQL stays 16.16 with pgvector 0.8.6, the same volume, configuration and IP. Only
Alpine package revisions change. Stable image references keep their names; the contract records the
new image IDs and receipts. A PostgreSQL or pgvector version change needs its own reviewed operator.

The release is described by a JSON plan. The operator checks every value, and prepare refuses to run
when the plan disagrees with the clean checkout, the CI evidence or this operator's copy in the commit:

  {"kind": "postgres-refresh",
   "commit": "<40-hex main commit that the clean SBC checkout is on>",
   "date": "<YYYYMMDD for the run directory, rollback tags and retained container names>",
   "ciRun": <ID of a successful full CI run of that commit on main>,
   "ciEvidence": "/home/orangepi/.local/state/diva-player/<dir>/ci-approved.json",
   "candidates": {"postgres": "sha256:<64 hex>", "migrate": "sha256:<64 hex>", "gateway": "sha256:<64 hex>"},
   "packageCounts": {"postgres": <n>, "migrate": <n>, "gateway": <n>},
   "source": {"df": "<sha256>", "schema": "<sha256>", "bundle": "<sha256>", "md": "<sha256>"}}

ciEvidence holds `gh run view <ciRun> --json databaseId,headSha,status,conclusion,workflowName,event,jobs`.
candidates, packageCounts and source come from stage-summary.json of postgres-build-stage.py.

Usage (root; prepare from a root-only copy, every other action from the frozen copy in the run directory):
  python3 -I -B operator.py prepare plan.json
  python3 -I -B /var/lib/diva-player-deploy/stateful-refresh-<date>-<commit7>/operator.py apply
  python3 -I -B /var/lib/diva-player-deploy/stateful-refresh-<date>-<commit7>/operator.py verify
  python3 -I -B /var/lib/diva-player-deploy/stateful-refresh-<date>-<commit7>/operator.py recover  (failure only)
  python3 -I -B /var/lib/diva-player-deploy/stateful-refresh-<date>-<commit7>/operator.py rescan   (receipts older than 1 hour, never gated)

The owner runs prepare, apply and verify in one line from Windows PowerShell; it stops at the first
failure. <DATE> and <REV7> are the plan's date and the first 7 digits of its commit. <OPERATOR_SHA256>
is `sha256sum ~/diva-player/scripts/sbc-stateful/postgres-refresh.py` on the clean checkout and
<PLAN_SHA256> that of the reviewed plan:

  ssh -t diva-sbc 'sudo sh -c ''set -e; umask 077; d=$(mktemp -d); cp /home/orangepi/diva-player/scripts/sbc-stateful/postgres-refresh.py $d/operator.py; cp /home/orangepi/.local/state/diva-player/stateful-refresh-<DATE>-tools/plan.json $d/plan.json; echo <OPERATOR_SHA256> $d/operator.py | sha256sum -c -; echo <PLAN_SHA256> $d/plan.json | sha256sum -c -; python3 -I -B $d/operator.py prepare $d/plan.json; cd /var/lib/diva-player-deploy/stateful-refresh-<DATE>-<REV7>; python3 -I -B operator.py apply; python3 -I -B operator.py verify'''
"""
import argparse
from contextlib import contextmanager
import copy
import gzip
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import secrets
import signal
import subprocess
import time

PLAYER = Path('/home/orangepi/diva-player')
PIPELINE = Path('/home/orangepi/diva-data-pipeline')
DEPLOY = Path('/var/lib/diva-player-deploy')
# CI evidence is read only from the owner's state directory.
EVIDENCE = PurePosixPath('/home/orangepi/.local/state/diva-player')
OPERATOR = 'scripts/sbc-stateful/postgres-refresh.py'
ENV = PLAYER / 'backend/.env'
CONTRACT = Path('/var/lib/diva-player-deploy/stateful-runtime-contract')
TRIVY = '/usr/local/libexec/diva-player/trivy-0.74.0'
TRIVY_SHA = 'fed2c9ca7d27191ada34524b5eaf5216a845c6d6f3246143c3b475552ffe5358'
PG = 'diva-player-postgres:16.16-pgvector-0.8.6-hardened-r1'
MIGRATE = 'diva-player-postgres-migrate:16.16-hardened-r1'
GW = 'diva-player-api-gateway:local'
STABLE = {'postgres': PG, 'migrate': MIGRATE, 'gateway': GW}
# component: scan service of validate-container-image-scan.py
SERVICES = {'postgres': 'pgvector-runtime', 'migrate': 'postgres-migrate-helper', 'gateway': 'gateway'}
TARGETS = [('postgres', 'vocadb_postgres'), ('gateway', 'vocadb_api_gateway')]
# Jobs of a full run of main that build and test the images; scan() below looks for known
# vulnerabilities. A push whose pull request already passed skips them: start the workflow by hand
# on main then (gh workflow run deploy.yml).
CI_JOBS = ('changes', 'runtime_validation', 'operations', 'images / images', 'images / packages', 'CI result')
RUNTIME_LOCK = PIPELINE / 'ml_pipeline/.ml-runtime-use.lock'
GIB = 1024 ** 3
CONTRACT_UPDATES = ('postgres_image_id', 'postgres_image_scan_receipt_sha256', 'postgres_dockerfile_sha256',
                    'postgres_schema_sha256', 'postgres_source_bundle_sha256', 'postgres_migrate_image_id',
                    'postgres_migrate_image_scan_receipt_sha256', 'postgres_migrate_dockerfile_sha256',
                    'player_commit', 'promotion_manifest_sha256')
GATE_TOKEN_SQL = "SELECT coalesce((SELECT value FROM sync_state WHERE key='diva_stateful_maintenance_gate'),'')"
MAINTENANCE_ROWS_SQL = ("SELECT count(*) FROM sync_state WHERE key IN "
                        "('diva_stateful_maintenance_gate','diva_stateful_maintenance_login_roles')")
FOREIGN_MARKERS = ('rolling-deployment-active', 'stateful-hardening-active', 'api-bridge-receipt.json')
GATE_ATTEMPTS = 60
PLAN_KEYS = {'kind', 'commit', 'date', 'ciRun', 'ciEvidence', 'candidates', 'packageCounts', 'source'}
SOURCE_KEYS = ('df', 'schema', 'bundle', 'md')
COMMIT = re.compile(r'[0-9a-f]{40}')
IMAGE_ID = re.compile(r'sha256:[0-9a-f]{64}')
SHA256 = re.compile(r'[0-9a-f]{64}')
DATE = re.compile(r'[0-9]{8}')
# Release values. configure() sets them from a checked plan; names keep the pattern of the 12/09 run.
ROOT = REV = CI = CI_RUN = SUFFIX = None
ROLLBACK = CANDIDATES = SOURCE = None


class Termination(BaseException):
    """SIGTERM must reach the recovery path instead of being swallowed as an ordinary error."""


def terminate(*_):
    raise Termination('Termination requested')


def require(value, message):
    if not value:
        raise RuntimeError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def file_digest(path, compressed=False):
    h = hashlib.sha256()
    length = 0
    with (gzip.open(path, 'rb') if compressed else path.open('rb')) as stream:
        for chunk in iter(lambda: stream.read(8 * 1024 * 1024), b''):
            h.update(chunk)
            length += len(chunk)
    return h.hexdigest(), length


def now():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def unique_object(pairs):
    keys = [key for key, _ in pairs]
    if len(set(keys)) != len(keys):
        raise ValueError('duplicate key')
    return dict(pairs)


def reject_constant(name):
    raise ValueError('non-finite number ' + name)


def text(value, pattern):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def positive_int(value):
    return type(value) is int and value > 0


def plan_date(value):
    if not text(value, DATE):
        return False
    try:
        time.strptime(value, '%Y%m%d')
    except ValueError:
        return False
    return True


def evidence_path(value):
    """An absolute, normalised path of a JSON file below the owner's state directory."""
    if not isinstance(value, str) or '\0' in value or posixpath.normpath(value) != value:
        return False
    path = PurePosixPath(value)
    return path.is_absolute() and EVIDENCE in path.parents and path.suffix == '.json'


def read_plan(data):
    """Parse and check a plan: every key is required and no other key is accepted."""
    require(isinstance(data, bytes) and len(data) <= 65536, 'Plan file is too large')
    try:
        plan = json.loads(data.decode('utf-8'), object_pairs_hook=unique_object, parse_constant=reject_constant)
    except ValueError as error:
        raise RuntimeError('Plan is not valid JSON: ' + str(error)) from None
    require(isinstance(plan, dict) and set(plan) == PLAN_KEYS, 'Plan keys must be exactly ' + ', '.join(sorted(PLAN_KEYS)))
    require(plan['kind'] == 'postgres-refresh', 'Plan is not a PostgreSQL refresh plan')
    require(text(plan['commit'], COMMIT), 'Plan commit must be a full 40-digit lowercase commit ID')
    require(plan_date(plan['date']), 'Plan date must be a calendar date written YYYYMMDD')
    require(positive_int(plan['ciRun']), 'Plan ciRun must be a positive integer')
    require(evidence_path(plan['ciEvidence']), 'Plan ciEvidence must be a JSON file below ' + str(EVIDENCE))
    for key, valid, kind in (('candidates', lambda value: text(value, IMAGE_ID), 'an image ID sha256:<64 hex>'),
                             ('packageCounts', positive_int, 'a positive integer')):
        values = plan[key]
        require(isinstance(values, dict) and set(values) == set(SERVICES),
                'Plan ' + key + ' must name exactly ' + ', '.join(SERVICES))
        for component in SERVICES:
            require(valid(values[component]), 'Plan ' + key + '.' + component + ' must be ' + kind)
    require(len(set(plan['candidates'].values())) == len(SERVICES), 'Plan candidates must be different images')
    source = plan['source']
    require(isinstance(source, dict) and set(source) == set(SOURCE_KEYS),
            'Plan source must name exactly ' + ', '.join(SOURCE_KEYS))
    for key in SOURCE_KEYS:
        require(text(source[key], SHA256), 'Plan source.' + key + ' must be a lowercase SHA-256')
    return plan


def configure(plan):
    """Set the release values from a checked plan."""
    global ROOT, REV, CI, CI_RUN, SUFFIX, ROLLBACK, CANDIDATES, SOURCE
    REV = plan['commit']
    label = plan['date'] + '-' + REV[:7]
    ROOT = DEPLOY / ('stateful-refresh-' + label)
    CI = Path(plan['ciEvidence'])
    CI_RUN = plan['ciRun']
    SUFFIX = plan['date'] + '_' + REV[:7]
    ROLLBACK = {component: reference.split(':', 1)[0] + ':rollback-' + label for component, reference in STABLE.items()}
    # component: (scan service, exact Alpine package count, exact candidate image ID built by the owner stage)
    CANDIDATES = {component: (service, plan['packageCounts'][component], plan['candidates'][component])
                  for component, service in SERVICES.items()}
    SOURCE = {key: plan['source'][key] for key in SOURCE_KEYS}


def start(action, plan_file, operator_file):
    """Configure the release. prepare reads the given plan and returns its bytes; every other action reads
    the plan frozen next to its operator.py and must run from that run directory."""
    if action == 'prepare':
        require(plan_file is not None, 'prepare needs the plan file')
        data = Path(plan_file).read_bytes()
        configure(read_plan(data))
        return data
    require(plan_file is None, action + ' reads the plan frozen in its run directory; pass no plan file')
    here = Path(operator_file).resolve().parent
    require((here / 'plan.json').is_file(), 'No frozen plan next to this operator; run ' + action + ' from the run directory')
    configure(read_plan((here / 'plan.json').read_bytes()))
    require(here == ROOT.resolve(), 'Run ' + action + ' from the frozen operator.py in ' + str(ROOT))
    return None


def call(args, input=None, timeout=300):
    result = subprocess.run(args, input=input, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if result.returncode:
        if not ROOT.is_dir():
            raise RuntimeError('Command failed before the run existed: ' + ' '.join(args[:6]))
        with (ROOT / 'commands.log').open('ab') as output:
            output.write(result.stderr)
        raise RuntimeError('Command failed: ' + args[0] + '; private commands.log retained')
    return result.stdout


def inspect(name):
    return json.loads(call(['docker', 'inspect', name]))[0]


def image(name):
    return json.loads(call(['docker', 'image', 'inspect', name]))[0]


def image_absent(name):
    return subprocess.run(['docker', 'image', 'inspect', name], stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, timeout=60).returncode != 0


def atomic(path, data):
    temp = path.with_name(path.name + '.tmp-' + secrets.token_hex(4))
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())
    os.replace(temp, path)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    os.fsync(fd)
    os.close(fd)


def save(name, value):
    atomic(ROOT / name, (json.dumps(value, sort_keys=True, indent=2) + '\n').encode())


def load(name):
    return json.loads((ROOT / name).read_text())


def module(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), ROOT / 'source/scripts' / (name + '.py'))
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


def baseline(item):
    return item['Id'], item['Image'], item['State']['StartedAt']


def containers():
    ids = call(['docker', 'ps', '-aq']).decode().split()
    return {c['Name'].lstrip('/'): c for c in json.loads(call(['docker', 'inspect', *ids]))}


def reserved_names_free(current):
    taken = {name + kind + SUFFIX for _, name in TARGETS for kind in ('_rollback_', '_failed_')} & set(current)
    require(not taken, 'Reserved container name already exists: ' + ', '.join(sorted(taken)))


def targets_healthy(current):
    for _, name in TARGETS:
        require(set(current[name]['NetworkSettings']['Networks']) == {'backend_default'}
                and current[name]['State']['Health']['Status'] == 'healthy', 'Unexpected target network or health: ' + name)


def admin_query(admin, sql):
    return call(['docker', 'exec', 'vocadb_postgres', 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', admin,
                 '-d', 'vocadb_recommender', '-Atq', '-c', sql]).decode().strip()


def admin_user(container):
    return dict(x.split('=', 1) for x in container['Config']['Env'])['POSTGRES_USER']


def parse_contract(text):
    pairs = [line.split('=', 1) for line in text.splitlines()]
    require(all(len(pair) == 2 for pair in pairs), 'Invalid runtime contract line')
    fields = dict(pairs)
    require(len(fields) == len(pairs), 'Duplicate runtime contract key')
    return fields


def encode_contract(fields):
    return ''.join(k + '=' + v + '\n' for k, v in fields.items()).encode()


def updated_contract(fields, prepared, promotion_sha):
    """Return the promoted contract; key order and every unrelated field stay identical."""
    result = dict(fields)
    result.update(postgres_image_id=prepared['images']['postgres'],
                  postgres_image_scan_receipt_sha256=prepared['receipts']['postgres'],
                  postgres_dockerfile_sha256=prepared['df'], postgres_schema_sha256=prepared['schema'],
                  postgres_source_bundle_sha256=prepared['bundle'],
                  postgres_migrate_image_id=prepared['images']['migrate'],
                  postgres_migrate_image_scan_receipt_sha256=prepared['receipts']['migrate'],
                  postgres_migrate_dockerfile_sha256=prepared['md'], player_commit=REV,
                  promotion_manifest_sha256=promotion_sha)
    require(list(result) == list(fields), 'Runtime contract keys changed')
    require({k for k in fields if fields[k] != result[k]} <= set(CONTRACT_UPDATES), 'Unexpected contract change')
    return result


def env_images(content):
    """Image overrides in backend/.env must be absent or equal to the unchanged stable references."""
    values = {}
    for line in content.decode().splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith('#'):
            continue
        key, separator, value = stripped.partition('=')
        key = key.removeprefix('export ').strip()
        if key in ('DIVA_POSTGRES_IMAGE', 'DIVA_POSTGRES_MIGRATE_IMAGE', 'DIVA_GATEWAY_IMAGE'):
            require(separator == '=' and key not in values, 'Ambiguous image override: ' + key)
            values[key] = value.strip()
    allowed = {'DIVA_POSTGRES_IMAGE': PG, 'DIVA_POSTGRES_MIGRATE_IMAGE': MIGRATE, 'DIVA_GATEWAY_IMAGE': GW}
    for key, value in values.items():
        require(value == allowed[key], 'Unexpected image override: ' + key)
    return values


def payload(old, new, new_labels=None):
    config = copy.deepcopy(old['Config'])
    host = copy.deepcopy(old['HostConfig'])
    config.update(Image=new, Hostname='', Domainname='')
    config['Labels']['com.docker.compose.image'] = new
    if new_labels is not None:
        config['Labels'].update(new_labels)
    networks = {}
    for name, network in old['NetworkSettings']['Networks'].items():
        networks[name] = {'Aliases': [a for a in network.get('Aliases') or [] if a != old['Id'][:12]]}
        # Nginx resolves its static upstream at startup. Reuse the released
        # address so Web does not need a restart or configuration reload.
        networks[name]['IPAMConfig'] = {'IPv4Address': network['IPAddress']}
        if network.get('GlobalIPv6Address'):
            networks[name]['IPAMConfig']['IPv6Address'] = network['GlobalIPv6Address']
    return {**config, 'HostConfig': host, 'NetworkingConfig': {'EndpointsConfig': networks}}


def compatible(old, new, service):
    require(new['Os'] == 'linux' and new['Architecture'] == 'arm64', 'Candidate platform mismatch')
    for key in ('User', 'Entrypoint', 'Cmd', 'WorkingDir', 'ExposedPorts', 'Volumes', 'StopSignal', 'Healthcheck', 'Env'):
        require(old['Config'].get(key) == new['Config'].get(key), 'Runtime default changed: ' + key)
    old_labels = old['Config'].get('Labels') or {}
    new_labels = new['Config'].get('Labels') or {}
    if service == 'postgres':
        for key in ('pg-major', 'pg-version', 'pgvector-version', 'pgvector-commit', 'runtime-contract', 'base-digest'):
            label = 'com.diva.postgres.' + key
            require(old_labels.get(label) is not None and old_labels.get(label) == new_labels.get(label),
                    'PostgreSQL binary contract changed: ' + key)
        require(new_labels['com.diva.postgres.pg-version'] == '16.16', 'Unexpected PostgreSQL version')
    elif service == 'migrate':
        for key in ('pg-major', 'pg-version', 'runtime-contract', 'base-digest'):
            label = 'com.diva.postgres-migrate.' + key
            require(old_labels.get(label) is not None and old_labels.get(label) == new_labels.get(label),
                    'Migration client contract changed: ' + key)
        require(new['Config'].get('User') == '65534:65534' and new['Config'].get('Entrypoint') == ['psql'],
                'Migration client defaults changed')
    else:
        require(service == 'gateway', 'Unknown service')


def boot_id():
    return Path('/proc/sys/kernel/random/boot_id').read_text().strip()


@contextmanager
def maintenance_locks(controller):
    """Use production directory interlocks; never leave an empty flock file."""
    import fcntl
    owned = []
    fd = os.open(RUNTIME_LOCK, os.O_RDONLY | os.O_NOFOLLOW)
    boot = boot_id()
    owner = (f'pid={os.getpid()}\ndeployment_id={controller.state["runId"]}\n'
             f'deployment_dir={ROOT}\nprivate_runtime={ROOT}\nboot_id={boot}\n').encode()
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        for name in ('stateful-hardening.lock', 'deploy.lock'):
            path = ROOT.parent / name
            if path.exists():
                require(path.is_dir() and not path.is_symlink(), 'Foreign interlock type')
                require(path.stat().st_uid == os.getuid() and path.stat().st_mode & 0o777 == 0o700, 'Foreign interlock directory metadata')
                record = path / 'owner'
                info = record.lstat()
                require(not record.is_symlink() and info.st_uid == os.getuid() and info.st_nlink == 1 and info.st_mode & 0o777 == 0o600,
                        'Foreign interlock owner metadata')
                previous = dict(line.split('=', 1) for line in record.read_text().splitlines())
                require(previous.get('deployment_id') == controller.state['runId'] and previous.get('deployment_dir') == str(ROOT), 'Foreign interlock owner')
                require(previous.get('pid', '').isdigit() and int(previous['pid']) > 1, 'Invalid interlock PID')
                # A PID recorded before a reboot cannot be alive even if the number was reused.
                require(previous.get('boot_id') not in (None, boot) or not Path('/proc', previous['pid']).exists(),
                        'Previous operator is still alive')
                require(set(p.name for p in path.iterdir()) == {'owner'}, 'Unexpected interlock contents')
                record.unlink()
                path.rmdir()
            path.mkdir(mode=0o700)
            try:
                atomic(path / 'owner', owner)
            except BaseException:
                for leftover in path.iterdir():
                    leftover.unlink()
                path.rmdir()
                raise
            owned.append((path, (path / 'owner').stat().st_ino))
        yield
    finally:
        # Unknown recovery failures retain both markers. A subsequent explicit
        # recover may adopt only this exact run after its previous process exits.
        if controller.state.get('phase') in ('prepared', 'completed', 'rolled-back'):
            for path, inode in reversed(owned):
                record = path / 'owner'
                require(record.stat().st_ino == inode and record.read_bytes() == owner, 'Interlock ownership changed')
                record.unlink()
                path.rmdir()
        os.close(fd)


def check_ci():
    result = json.loads(CI.read_text())
    require(result['databaseId'] == CI_RUN and result['headSha'] == REV and result['status'] == 'completed'
            and result['conclusion'] == 'success' and result['workflowName'] == 'Deploy DIVA Player'
            and result['event'] in ('push', 'workflow_dispatch'), 'Exact full CI evidence missing')
    require(all(job['conclusion'] in ('success', 'skipped') for job in result['jobs'])
            and set(CI_JOBS) <= {job['name'] for job in result['jobs'] if job['conclusion'] == 'success'},
            'Required CI jobs did not pass')


def check_source():
    git = ['runuser', '-u', 'orangepi', '--', 'git', '-C', str(PLAYER)]
    require(call(git + ['rev-parse', 'HEAD']).decode().strip() == REV, 'Active source changed')
    require(not call(git + ['status', '--porcelain', '--untracked-files=no']).strip(), 'Active source is dirty')
    require(call(git + ['ls-remote', 'origin', 'refs/heads/main']).decode().split()[0] == REV, 'Main changed')
    return git


def check_operator(git):
    """The running operator must be the copy in the planned commit, so code and plan pass one review."""
    require(call(git + ['cat-file', 'blob', REV + ':' + OPERATOR]) == Path(__file__).read_bytes(),
            'This operator is not ' + OPERATOR + ' of the planned commit')


def scan(component, image_id, verify=False):
    service, count, _ = CANDIDATES[component]
    report = ROOT / (component + '-report.json')
    receipt = ROOT / (component + '-receipt.json')
    cache = ROOT / 'scan-cache'
    args = ['/usr/bin/python3', '-I', '-B', str(ROOT / 'source/scripts/validate-container-image-scan.py'),
            'verify' if verify else 'validate', '--service', service, '--expected-image-id', image_id,
            '--expected-architecture', 'arm64', '--expected-os', 'linux', '--expected-os-family', 'alpine',
            '--report', str(report), '--receipt', str(receipt), '--db-metadata', str(cache / 'db/metadata.json'),
            '--db', str(cache / 'db/trivy.db')]
    if verify:
        args += ['--expected-receipt-sha256', load('prepared.json')['receipts'][component]]
    else:
        start = now()
        call([TRIVY, 'image', '--config', str(ROOT / 'trivy.yaml'), '--cache-dir', str(cache), '--ignorefile',
              str(ROOT / 'ignore'), '--skip-db-update', '--image-src', 'docker', '--scanners', 'vuln',
              '--severity', 'HIGH,CRITICAL', '--list-all-pkgs', '--format', 'json', '--output', str(report),
              '--exit-code', '1', '--timeout', '30m', image_id], timeout=1800)
        args += ['--inventory-bound', f'os-pkgs:alpine:{count}:{count}:1', '--scanner-version', '0.74.0',
                 '--scanner-sha256', TRIVY_SHA, '--scan-started-at', start, '--scan-completed-at', now()]
    result = json.loads(call(args, timeout=300))
    require(result['ok'] is True and result.get('highCriticalCount', 0) == 0, 'Scan receipt failed')
    return digest(receipt.read_bytes())


def free_bytes():
    disk = os.statvfs(ROOT.parent)
    return disk.f_bavail * disk.f_frsize


def capacity(scan_db=True):
    """No builds run here: keep the backup reserve, 8 GiB margin, 1 GiB dump and, before a scan, 3 GiB for its DB."""
    report = json.loads(subprocess.check_output(['runuser', '-u', 'orangepi', '--', str(PIPELINE / 'ml_pipeline/.venv/bin/python'),
                                                '-B', str(PIPELINE / 'report_sbc_capacity.py')], timeout=120))
    require(report['status'] == 'success', 'Capacity requirements unknown')
    required = report['requiredFreeBytes'] + 8 * GIB + 1 * GIB + (3 * GIB if scan_db else 0)
    free = free_bytes()
    require(free >= required, 'Insufficient space for backup, scan and operational reserves')
    return {'freeBytes': free, 'requiredFreeBytes': required, 'backupRequiredBytes': report['requiredFreeBytes'],
            'builds': False, 'checkedAt': now()}


def fresh_scans():
    """Download one scan DB and scan every candidate against it (receipts are valid for one hour)."""
    require(digest(Path(TRIVY).read_bytes()) == TRIVY_SHA, 'Scanner identity mismatch')
    (ROOT / 'scan-cache').mkdir(mode=0o700)
    call([TRIVY, 'image', '--cache-dir', str(ROOT / 'scan-cache'), '--download-db-only'], timeout=1800)
    return {component: scan(component, candidate) for component, (service, count, candidate) in CANDIDATES.items()}


def prepare(plan):
    require(not ROOT.exists(), 'Run already exists')
    check_ci()
    git = check_source()
    check_operator(git)
    require(not any((ROOT.parent / n).exists() for n in ('deploy.lock', 'stateful-hardening.lock', *FOREIGN_MARKERS)),
            'Another deployment is active')
    budget = capacity()
    ROOT.mkdir(mode=0o700)
    atomic(ROOT / 'operator.py', Path(__file__).read_bytes())
    atomic(ROOT / 'plan.json', plan)
    save('capacity-before.json', budget)
    source = ROOT / 'source'
    source.mkdir(mode=0o700)
    call(['tar', '-x', '-C', str(source)], input=call(git + ['archive', REV, 'scripts', 'backend/database', 'backend/api-gateway']))
    df = digest((source / 'backend/database/Dockerfile.pgvector').read_bytes())
    schema = digest((source / 'backend/database/schema.sql').read_bytes())
    md = digest((source / 'backend/database/Dockerfile.migrate').read_bytes())
    bundle = digest((f'dockerfile.sha256={df}\npgvector.archive.sha256=d076a3098010905fd60256649327809651f6288327db6413f0938305f62ea299\n'
                     f'pgvector.commit=8ee86c96f0fd72390f890aa8a336fda6d3ab4c6c\nschema.sha256={schema}\n').encode())
    require({'df': df, 'schema': schema, 'bundle': bundle, 'md': md} == SOURCE, 'Reviewed source attestation differs')
    before = containers()
    targets_healthy(before)
    reserved_names_free(before)
    require(admin_query(admin_user(before['vocadb_postgres']), MAINTENANCE_ROWS_SQL) == '0',
            'A maintenance writer gate or login-role record already exists')
    contract = CONTRACT.read_bytes()
    fields = parse_contract(contract.decode())
    require(fields['status'] == 'completed' and fields['postgres_image_reference'] == PG
            and fields['postgres_migrate_image_reference'] == MIGRATE
            and fields['postgres_image_id'] == before['vocadb_postgres']['Image'] == image(PG)['Id']
            and fields['postgres_migrate_image_id'] == image(MIGRATE)['Id']
            and image(GW)['Id'] == before['vocadb_api_gateway']['Image'], 'Current runtime contract or tags differ')
    for component, reference in ROLLBACK.items():
        require(image_absent(reference), 'Rollback tag already exists: ' + reference)
    environment = ENV.read_bytes()
    env_images(environment)
    save('containers.before.json', before)
    atomic(ROOT / 'contract.before', contract)
    old = {'postgres': image(before['vocadb_postgres']['Image']), 'gateway': image(before['vocadb_api_gateway']['Image']),
           'migrate': image(fields['postgres_migrate_image_id'])}
    for component, (service, count, candidate) in CANDIDATES.items():
        item = image(candidate)
        require(item['Id'] == candidate and (item['Config'].get('Labels') or {}).get('org.opencontainers.image.revision') == REV,
                'Candidate identity mismatch: ' + component)
        compatible(old[component], item, component)
    pg_labels = image(CANDIDATES['postgres'][2])['Config']['Labels']
    require(pg_labels['com.diva.postgres.dockerfile-sha256'] == df and pg_labels['com.diva.postgres.schema-sha256'] == schema
            and pg_labels['com.diva.postgres.source-bundle-sha256'] == bundle
            and image(CANDIDATES['migrate'][2])['Config']['Labels']['com.diva.postgres-migrate.dockerfile-sha256'] == md,
            'Candidate source attestation differs')
    require(call(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'postgres', CANDIDATES['postgres'][2],
                  '--version']).strip() == b'postgres (PostgreSQL) 16.16', 'PostgreSQL version changed')
    config = call(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'cat', CANDIDATES['gateway'][2],
                   '/usr/local/etc/haproxy/haproxy.cfg'])
    require(config == call(['docker', 'exec', 'vocadb_api_gateway', 'cat', '/usr/local/etc/haproxy/haproxy.cfg']),
            'Gateway configuration changed')
    atomic(ROOT / 'trivy.yaml', b'{}\n')
    atomic(ROOT / 'ignore', b'')
    receipts = fresh_scans()
    save('prepared.json', {'revision': REV, 'images': {k: v[2] for k, v in CANDIDATES.items()}, 'receipts': receipts,
                           'old': {k: v['Id'] for k, v in old.items()}, 'environmentSha256': digest(environment),
                           'contractBeforeSha': digest(contract), 'createdAt': now(), **SOURCE})
    print(json.dumps({'prepared': True, 'images': {k: v[2] for k, v in CANDIDATES.items()}, 'receipts': receipts}), flush=True)


def controller():
    cut = module('sbc-postgres-cutover')
    cut.STATE_ROOT = ROOT
    ctl = cut.Controller(ROOT)
    ctl.rollback_mode = True
    return cut, ctl


def held_token(ctl):
    """Current writer-gate token, or None when PostgreSQL cannot answer."""
    try:
        return ctl.query('vocadb_postgres', GATE_TOKEN_SQL)
    except (RuntimeError, subprocess.SubprocessError):
        return None


def acquire_gate(ctl, attempts=GATE_ATTEMPTS, pause=2):
    """Retry like the controller worker. The gate SQL is one transaction, so a refusal changes nothing;
    if psql committed but its answer was lost, the stored token shows that this run owns the gate."""
    for attempt in range(attempts):
        try:
            ctl.gate('vocadb_postgres')
            return
        except (RuntimeError, subprocess.SubprocessError):
            if held_token(ctl) == ctl.state['gateToken']:
                return
            if attempt == attempts - 1:
                raise RuntimeError('Writer gate stayed busy; nothing was changed and apply may be retried')
            time.sleep(pause)


def gate_or_stay_prepared(ctl):
    """Gate writers while the run is still 'prepared'. A failure releases this run's own gate when it is
    held, so the run stays retryable; if that cannot be confirmed the run needs an explicit recover."""
    try:
        acquire_gate(ctl)
    except BaseException:
        try:
            held = ctl.query('vocadb_postgres', GATE_TOKEN_SQL)
            if held == ctl.state['gateToken']:
                ctl.gate('vocadb_postgres', release=True)
        except BaseException:
            ctl.mark('recovery-required')
        raise


def recover(ctl, before=None):
    require(ctl.state.get('phase') not in (None, 'prepared', 'completed', 'rolled-back'),
            'Nothing to roll back in phase ' + str(ctl.state.get('phase')))
    before = before or load('containers.before.json')
    prepared = load('prepared.json')
    for service, name in reversed(TARGETS):
        old = before[name]
        try:
            live = inspect(name)
        except RuntimeError:
            live = None
        if live and live['Id'] != old['Id']:
            require(live['Image'] == prepared['images'][service], 'Unknown replacement; preserve everything')
            call(['docker', 'stop', '--time', '45', live['Id']], timeout=60)
            call(['docker', 'rename', live['Id'], name + '_failed_' + SUFFIX])
            call(['docker', 'network', 'disconnect', 'backend_default', live['Id']])
        current = inspect(old['Id'])
        if current['Name'] != '/' + name:
            call(['docker', 'rename', old['Id'], name])
        if 'backend_default' not in current['NetworkSettings']['Networks']:
            network = old['NetworkSettings']['Networks']['backend_default']
            args = ['docker', 'network', 'connect', '--ip', network['IPAddress']]
            if network.get('GlobalIPv6Address'):
                args += ['--ip6', network['GlobalIPv6Address']]
            for alias in network.get('Aliases') or []:
                if alias != old['Id'][:12]:
                    args += ['--alias', alias]
            call(args + ['backend_default', old['Id']])
        if not inspect(old['Id'])['State']['Running']:
            call(['docker', 'start', old['Id']])
    # Restore the published identity first so a slow PostgreSQL start cannot leave the new tags or contract.
    for component, reference in STABLE.items():
        call(['docker', 'tag', prepared['old'][component], reference])
    atomic(CONTRACT, (ROOT / 'contract.before').read_bytes())
    ctl.ready('vocadb_postgres', 60)
    token = ctl.query('vocadb_postgres', GATE_TOKEN_SQL)
    released = token == ctl.state['gateToken']
    if released:
        ctl.gate('vocadb_postgres', True)
    # A foreign gate is never touched: it can only exist if this run never gated writers.
    ctl.resume_api()
    ctl.api_ready()
    ctl.mark('rolled-back', completedAt=now(), writerGateReleased=released, foreignGatePresent=bool(token) and not released)
    print(json.dumps({'status': 'rolled-back', 'writerGateReleased': released}), flush=True)


def release_prepared_gate(ctl):
    """An interrupted gate attempt may leave this run's own gate while the run is still 'prepared'."""
    held = ctl.query('vocadb_postgres', GATE_TOKEN_SQL)
    require(held == ctl.state['gateToken'], 'Nothing to recover: apply never changed anything; run apply or rescan')
    ctl.gate('vocadb_postgres', release=True)
    print(json.dumps({'status': 'prepared', 'writerGateReleased': True}), flush=True)


def explicit_recover():
    cut, ctl = controller()
    require(ctl.state.get('runId'), 'Apply never started; nothing to recover')
    phase = ctl.state.get('phase')
    require(phase not in ('completed', 'rolled-back'), 'Nothing to recover in phase ' + str(phase))
    with maintenance_locks(ctl):
        if phase == 'prepared':
            release_prepared_gate(ctl)
        else:
            recover(ctl)


def after_apply_failure(ctl, released, images, before):
    """Record the outcome of a failed apply; the caller re-raises."""
    # psql may have committed the release before its answer was lost; the token is then gone.
    if not released and ctl.state.get('phase') == 'publishing-contract' and held_token(ctl) == '':
        released = True
    if released:
        # Writers are open on the new runtime and the contract is published: never roll back.
        if ctl.state.get('phase') != 'completed':
            ctl.mark('completed', completedAt=now(), images=images, completedAfterError=True)
        return
    ctl.mark('recovery-required')
    recover(ctl, before)


def apply():
    check_ci()
    check_source()
    prepared = load('prepared.json')
    before = load('containers.before.json')
    cut, ctl = controller()
    if not ctl.state:
        ctl.mark('prepared', runId=time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()) + '-' + str(os.getpid()),
                 adminUser=admin_user(before['vocadb_postgres']), gateToken=secrets.token_hex(32), apiReadyBudgetSeconds=360,
                 apiSlotIds={n: before[n]['Id'] for n in ('vocadb_api_a', 'vocadb_api_b')})
    require(ctl.state['phase'] == 'prepared', 'Apply is single-use; inspect/recover instead')
    with maintenance_locks(ctl):
        require(not any((ROOT.parent / n).exists() for n in FOREIGN_MARKERS), 'Another deployment is active')
        require(CONTRACT.read_bytes() == (ROOT / 'contract.before').read_bytes(), 'Runtime contract changed')
        current = containers()
        require({n: baseline(c) for n, c in current.items()} == {n: baseline(c) for n, c in before.items()}, 'Container baseline changed')
        targets_healthy(current)
        reserved_names_free(current)
        fields = parse_contract(CONTRACT.read_text())
        projection = digest(cut.encoded(ctl.compose()))
        require(projection == fields['stateful_compose_projection_sha256'], 'Stateful Compose projection changed')
        require(digest(ENV.read_bytes()) == prepared['environmentSha256'], 'Production environment changed')
        for component, (service, count, candidate) in CANDIDATES.items():
            require(image(candidate)['Id'] == candidate and prepared['images'][component] == candidate,
                    'Candidate image missing or changed: ' + component)
            scan(component, candidate, True)
        for component, reference in STABLE.items():
            require(image(reference)['Id'] == prepared['old'][component], 'Current image tag changed: ' + component)
        for component, reference in ROLLBACK.items():
            # A failed earlier attempt may already have bound the exact old image.
            require(image_absent(reference) or image(reference)['Id'] == prepared['old'][component], 'Rollback tag conflicts: ' + reference)
        held = ctl.query('vocadb_postgres', GATE_TOKEN_SQL)
        require(held in ('', ctl.state['gateToken']), 'Another maintenance writer gate is active')
        if not held:
            require(ctl.query('vocadb_postgres', MAINTENANCE_ROWS_SQL) == '0', 'A maintenance login-role record remains')
        save('capacity-apply.json', capacity(scan_db=False))
        gate_or_stay_prepared(ctl)
        released = False
        try:
            ctl.mark('writers-gated')
            for component, reference in ROLLBACK.items():
                if image_absent(reference):
                    call(['docker', 'tag', prepared['old'][component], reference])
                require(image(reference)['Id'] == prepared['old'][component], 'Rollback tag conflicts: ' + reference)
            backup = 'postgres-' + time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()) + '-' + secrets.token_hex(4)
            manifest = module('postgres-restore-backup').capture(ROOT / backup, 'vocadb_postgres', ctl.state['adminUser'], 'vocadb_recommender', backup)
            call(['docker', 'exec', '-i', 'vocadb_postgres', 'pg_restore', '--list'], input=(ROOT / backup / 'postgres.dump').read_bytes())
            ctl.mark('backup-verified', backup=backup, manifestSha=digest((ROOT / backup / 'manifest.json').read_bytes()))
            for name in ctl.state['apiSlotIds']:
                call(['docker', 'pause', before[name]['Id']])
            ctl.mark('api-paused', outageStartedAt=now())
            for service, name in TARGETS:
                old = before[name]
                new = prepared['images'][service]
                ctl.mark(service + '-replacing', activeService=service)
                call(['docker', 'stop', '--time', '45', old['Id']], timeout=60)
                call(['docker', 'rename', old['Id'], name + '_rollback_' + SUFFIX])
                call(['docker', 'network', 'disconnect', 'backend_default', old['Id']])
                conn = cut.Engine()
                conn.request('POST', '/v1.47/containers/create?name=' + name, json.dumps(payload(old, new, image(new)['Config'].get('Labels') or {})), {'Content-Type': 'application/json'})
                response = conn.getresponse()
                data = response.read()
                conn.close()
                require(response.status == 201, 'Replacement create rejected')
                cid = json.loads(data)['Id']
                ctl.mark(service + '-created', **{service + 'Id': cid})
                call(['docker', 'start', cid])
                call(['docker', 'tag', new, STABLE[service]])
                if service == 'postgres':
                    ctl.ready(name, 60)
                    require(ctl.query(name, 'SHOW server_version') == '16.16', 'Running PostgreSQL version differs')
                ctl.mark(service + '-running')
            require(inspect('vocadb_postgres')['Mounts'] == before['vocadb_postgres']['Mounts'], 'PostgreSQL mounts changed')
            verify = module('postgres-restore-verify')
            require(verify._table_counts('vocadb_postgres', ctl.state['adminUser']) == manifest['validationBaseline']['tableCounts'], 'Table counts changed')
            require(verify._migrations('vocadb_postgres', ctl.state['adminUser'])['rows'] == manifest['validationBaseline']['migrations'], 'Migrations changed')
            require(verify._extensions('vocadb_postgres', ctl.state['adminUser']) == manifest['validationBaseline']['extensions'], 'Extensions changed')
            for database in ('postgres', 'vocadb_recommender'):
                verify._collation('vocadb_postgres', ctl.state['adminUser'], database)
            verify._indexes('vocadb_postgres', ctl.state['adminUser'])
            ctl.resume_api()
            ctl.api_ready()
            for name, old in before.items():
                if name not in ('vocadb_postgres', 'vocadb_api_gateway'):
                    require(baseline(inspect(name)) == baseline(old), 'Unrelated container changed: ' + name)
            call(['docker', 'tag', prepared['images']['migrate'], MIGRATE])
            require(all(image(STABLE[c])['Id'] == prepared['images'][c] for c in STABLE), 'Stable tags were not promoted')
            require(digest(cut.encoded(ctl.compose())) == projection, 'Stateful Compose projection changed')
            save('promotion.json', {'oldContractSha': prepared['contractBeforeSha'], 'images': prepared['images'],
                                    'receipts': prepared['receipts'], 'rollbackTags': ROLLBACK, 'oldImages': prepared['old'],
                                    'backup': backup, 'sameVolume': True, 'completedAt': now()})
            ctl.mark('publishing-contract')
            atomic(CONTRACT, encode_contract(updated_contract(fields, prepared, digest((ROOT / 'promotion.json').read_bytes()))))
            ctl.gate('vocadb_postgres', release=True)
            released = True
            ctl.mark('completed', completedAt=now(), images=prepared['images'])
        except BaseException:
            after_apply_failure(ctl, released, prepared['images'], before)
            raise
    print(json.dumps({'status': 'completed', 'images': prepared['images']}), flush=True)


def rescan():
    """Replace expired scan receipts for a run that never gated writers (receipts are valid for one hour)."""
    require((ROOT / 'prepared.json').exists(), 'Run was not prepared')
    state = json.loads((ROOT / 'state.json').read_text()) if (ROOT / 'state.json').exists() else {}
    require(state.get('phase') in (None, 'prepared'), 'Rescan is only for a run that never gated writers')
    require(not any((ROOT.parent / n).exists() for n in ('deploy.lock', 'stateful-hardening.lock')), 'An operator holds the interlock')
    check_ci()
    check_source()
    prepared = load('prepared.json')
    for component, (service, count, candidate) in CANDIDATES.items():
        require(image(candidate)['Id'] == candidate and prepared['images'][component] == candidate,
                'Candidate image missing or changed: ' + component)
    archive = ROOT / ('superseded-scan-' + time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()))
    archive.mkdir(mode=0o700)
    for component in CANDIDATES:
        for kind in ('-report.json', '-receipt.json'):
            path = ROOT / (component + kind)
            if path.exists():
                os.replace(path, archive / path.name)
    cache = ROOT / 'scan-cache'
    if cache.exists():
        # The superseded raw DB is only needed by the superseded receipts; free its space for the new one.
        (cache / 'db/trivy.db').unlink(missing_ok=True)
        os.replace(cache, archive / 'scan-cache')
    save('capacity-rescan.json', capacity())
    receipts = fresh_scans()
    prepared.update(receipts=receipts, rescannedAt=now(), supersededScans=[*prepared.get('supersededScans', []), archive.name])
    save('prepared.json', prepared)
    print(json.dumps({'rescanned': True, 'receipts': receipts}), flush=True)


def compact_scan_db():
    """Preserve the exact scan DB as gzip once the run is complete; the receipts keep the raw payload hash."""
    raw = ROOT / 'scan-cache/db/trivy.db'
    target = raw.with_name('trivy.db.gz')
    if not raw.exists() and target.exists():
        return load('scan-db-compaction.json')
    identities = set()
    for component in CANDIDATES:
        database = json.loads((ROOT / (component + '-receipt.json')).read_text())['database']
        identities.add((database['dbSha256'], database['dbSize']))
    require(len(identities) == 1, 'Receipts refer to different databases')
    expected = identities.pop()
    require(file_digest(raw) == expected, 'Scan DB does not match receipts')
    temp = target.with_name('.trivy.db.gz.tmp-' + secrets.token_hex(4))
    with raw.open('rb') as source, temp.open('xb') as written:
        with gzip.GzipFile(fileobj=written, mode='wb', compresslevel=6) as output:
            for chunk in iter(lambda: source.read(8 * 1024 * 1024), b''):
                output.write(chunk)
        written.flush()
        os.fsync(written.fileno())
    require(file_digest(temp, True) == expected, 'Compressed scan DB does not match receipts')
    os.replace(temp, target)
    result = {'payloadSha256': expected[0], 'payloadBytes': expected[1], 'archivePath': str(target),
              'archiveSha256': file_digest(target)[0], 'archiveBytes': target.stat().st_size, 'checkedAt': now()}
    save('scan-db-compaction.json', result)
    raw.unlink()
    fd = os.open(raw.parent, os.O_RDONLY | os.O_DIRECTORY)
    os.fsync(fd)
    os.close(fd)
    return result


def verify_deployment():
    state = load('state.json')
    require(state['phase'] == 'completed', 'Refresh is not completed')
    prepared = load('prepared.json')
    before = load('containers.before.json')
    spec = importlib.util.spec_from_file_location('runtime', ROOT / 'source/scripts/sbc-runtime-contract.py')
    runtime = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runtime)
    targets = {}
    unchanged = []
    for name, old in before.items():
        current = inspect(name)
        if name in ('vocadb_postgres', 'vocadb_api_gateway'):
            service = 'postgres' if name == 'vocadb_postgres' else 'gateway'
            require(current['Image'] == prepared['images'][service] and current['State']['Health']['Status'] == 'healthy',
                    'Target image or health differs: ' + name)
            require(runtime.runtime_fingerprint(current) == runtime.runtime_fingerprint(old), 'Runtime configuration changed: ' + name)
            require(current['Mounts'] == old['Mounts'], 'Mounts changed: ' + name)
            require(current['NetworkSettings']['Networks']['backend_default']['IPAddress']
                    == old['NetworkSettings']['Networks']['backend_default']['IPAddress'], 'IP changed: ' + name)
            require(inspect(old['Id'])['State']['Running'] is False, 'Old container still running: ' + name)
            targets[service] = {'containerId': current['Id'], 'imageId': current['Image'], 'oldContainerRetained': old['Id']}
        else:
            require(baseline(current) == baseline(old) and not current['State'].get('Paused'), 'Unrelated container changed: ' + name)
            unchanged.append(name)
    for component, reference in STABLE.items():
        require(image(reference)['Id'] == prepared['images'][component], 'Stable tag differs: ' + reference)
        require(image(ROLLBACK[component])['Id'] == prepared['old'][component], 'Rollback tag differs: ' + component)
    contract = parse_contract(CONTRACT.read_text())
    require(contract == updated_contract(parse_contract((ROOT / 'contract.before').read_text()), prepared,
                                         digest((ROOT / 'promotion.json').read_bytes())), 'Runtime contract differs')
    require(not any((ROOT.parent / n).exists() for n in ('deploy.lock', 'stateful-hardening.lock', 'rolling-deployment-active',
                                                         'stateful-hardening-active')), 'Interlock remains')
    backup = ROOT / state['backup']
    manifest = json.loads((backup / 'manifest.json').read_text())
    require(digest((backup / 'manifest.json').read_bytes()) == state['manifestSha'], 'Backup manifest changed')
    require(file_digest(backup / manifest['database']['file'])[0] == manifest['database']['sha256'], 'Backup dump changed')

    def query(sql):
        return admin_query(state['adminUser'], sql)

    require(query(MAINTENANCE_ROWS_SQL) == '0', 'Maintenance gate remains')
    roles = json.loads(query("SELECT json_build_object('members',count(*),'login',count(*) FILTER (WHERE r.rolcanlogin)) FROM pg_auth_members m "
                             "JOIN pg_roles p ON p.oid=m.roleid JOIN pg_roles r ON r.oid=m.member WHERE p.rolname='diva_pipeline_runtime'"))
    require(roles['members'] > 0 and roles['members'] == roles['login'], 'Pipeline login roles were not restored')
    stats = call(['docker', 'exec', '-i', 'vocadb_api_gateway', 'socat', '-', 'UNIX-CONNECT:/tmp/haproxy-admin.sock'],
                 input=b'show stat\n').decode()
    import csv
    rows = csv.DictReader(stats.lstrip('# ').splitlines())
    servers = {r['svname']: r['status'] for r in rows if r['pxname'] == 'api_nodes' and r['svname'] in ('api_a', 'api_b')}
    require(servers == {'api_a': 'UP', 'api_b': 'UP'}, 'Gateway API servers are not UP')
    compaction = compact_scan_db()
    report = {'checkedAt': now(), 'status': state['phase'], 'completedAt': state['completedAt'],
              'outageStartedAt': state['outageStartedAt'], 'targets': targets, 'unchangedContainers': sorted(unchanged),
              'stableTags': {STABLE[c]: prepared['images'][c] for c in STABLE}, 'rollbackTags': ROLLBACK,
              'writerGateReleased': True, 'pipelineRoles': roles, 'gatewayServers': servers,
              'receipts': prepared['receipts'], 'scanDbCompaction': compaction,
              'backup': {'runId': state['backup'], 'sha256': manifest['database']['sha256'],
                         'tableCount': len(manifest['validationBaseline']['tableCounts']),
                         'migrationCount': len(manifest['validationBaseline']['migrations'])},
              'operatorSha256': digest((ROOT / 'operator.py').read_bytes()),
              'planSha256': digest((ROOT / 'plan.json').read_bytes()),
              'contractSha256': digest(CONTRACT.read_bytes()), 'freeBytes': free_bytes()}
    target = ROOT / 'post-deployment-verification.json'
    require(not target.exists(), 'Verification already recorded')
    save('post-deployment-verification.json', report)
    print(json.dumps(report, sort_keys=True), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['prepare', 'apply', 'verify', 'recover', 'rescan'])
    parser.add_argument('plan', nargs='?', help='release plan JSON (prepare only)')
    args = parser.parse_args()
    require(os.getuid() == 0, 'Administrator authentication required')
    plan = start(args.action, args.plan, __file__)
    os.umask(0o077)
    signal.signal(signal.SIGTERM, terminate)
    # A dropped SSH session must not kill the operator between journal steps.
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    {'prepare': lambda: prepare(plan), 'apply': apply, 'verify': verify_deployment, 'recover': explicit_recover,
     'rescan': rescan}[args.action]()


if __name__ == '__main__':
    main()
