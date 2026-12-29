#!/usr/bin/env python3
"""Same-version Qdrant runtime refresh on the SBC (root operator).

First run on 2026-12-10 for player 6fed27e and the glibc CVE-2026-136270 fix (run
qdrant-refresh-20261209-6fed27e). Based on the completed 2026-12-09 PostgreSQL/gateway refresh operator
(e199ffe). Qdrant stays 1.19.0 from the same pinned base digest, on the same volume, configuration, IP,
aliases and loopback ports. Only the planned package rows of the scratch runtime change (on 12/10 libc6
2.41-12+deb13u3 -> 2.41-12+deb13u6). The stable image reference keeps its name; the runtime contract
records the new image ID, receipt and Dockerfile. A Qdrant version change needs its own reviewed operator.

The release is described by a JSON plan. The operator checks every value, and prepare refuses to run
when the plan disagrees with the clean checkout, the CI evidence or this operator's copy in the commit:

  {"kind": "qdrant-refresh",
   "commit": "<40-hex main commit that the clean SBC checkout is on>",
   "date": "<YYYYMMDD for the run directory, rollback tag and retained container names>",
   "ciRun": <ID of a successful full CI run of that commit on main>,
   "ciEvidence": "/home/orangepi/.local/state/diva-player/<dir>/ci-approved.json",
   "candidate": "sha256:<64 hex>",
   "production": "sha256:<64 hex of the running image>",
   "dockerfileSha256": "<sha256 of backend/qdrant/Dockerfile>",
   "packageCount": <n>,
   "packageChanges": [["<old runtime-packages.tsv row>", "<new row of the same package>"]]}

ciEvidence holds `gh run view <ciRun> --json databaseId,headSha,status,conclusion,workflowName,event,jobs`.
The other values are those of qdrant-build-stage.py and its stage-summary.json.

Usage (root; prepare from a root-only copy, every other action from the frozen copy in the run directory):
  python3 -I -B operator.py prepare plan.json
  python3 -I -B /var/lib/diva-player-deploy/qdrant-refresh-<date>-<commit7>/operator.py apply
  python3 -I -B /var/lib/diva-player-deploy/qdrant-refresh-<date>-<commit7>/operator.py verify
  python3 -I -B /var/lib/diva-player-deploy/qdrant-refresh-<date>-<commit7>/operator.py recover  (failure only)
  python3 -I -B /var/lib/diva-player-deploy/qdrant-refresh-<date>-<commit7>/operator.py rescan   (receipt older than 1 hour, never gated)

The owner runs prepare, apply and verify in one line from Windows PowerShell; it stops at the first
failure. <DATE> and <REV7> are the plan's date and the first 7 digits of its commit. <OPERATOR_SHA256>
is `sha256sum ~/diva-player/scripts/sbc-stateful/qdrant-refresh.py` on the clean checkout and
<PLAN_SHA256> that of the reviewed plan:

  ssh -t diva-sbc 'sudo sh -c ''set -e; umask 077; d=$(mktemp -d); cp /home/orangepi/diva-player/scripts/sbc-stateful/qdrant-refresh.py $d/operator.py; cp /home/orangepi/.local/state/diva-player/qdrant-refresh-<DATE>-tools/plan.json $d/plan.json; echo <OPERATOR_SHA256> $d/operator.py | sha256sum -c -; echo <PLAN_SHA256> $d/plan.json | sha256sum -c -; python3 -I -B $d/operator.py prepare $d/plan.json; cd /var/lib/diva-player-deploy/qdrant-refresh-<DATE>-<REV7>; python3 -I -B operator.py apply; python3 -I -B operator.py verify'''
"""
import argparse
from contextlib import contextmanager
import copy
import gzip
import hashlib
import http.client
import importlib.util
import io
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import secrets
import signal
import subprocess
import tarfile
import time
import urllib.parse
import urllib.request

PLAYER = Path('/home/orangepi/diva-player')
PIPELINE = Path('/home/orangepi/diva-data-pipeline')
DEPLOY = Path('/var/lib/diva-player-deploy')
# CI evidence is read only from the owner's state directory.
EVIDENCE = PurePosixPath('/home/orangepi/.local/state/diva-player')
OPERATOR = 'scripts/sbc-stateful/qdrant-refresh.py'
ENV = PLAYER / 'backend/.env'
CONTRACT = Path('/var/lib/diva-player-deploy/stateful-runtime-contract')
TRIVY = '/usr/local/libexec/diva-player/trivy-0.74.0'
TRIVY_SHA = 'fed2c9ca7d27191ada34524b5eaf5216a845c6d6f3246143c3b475552ffe5358'
STABLE = 'diva-player-qdrant:v1.19.0-hardened-r1'
NAME = 'vocadb_qdrant'
SERVICE = 'qdrant-runtime'
SAME_EVIDENCE = ('qdrant-binary.sha256', 'qdrant-config-tree.sha256', 'qdrant-config-files.sha256',
                 'ca-certificates-bundle.sha256', 'application-files.sha256', 'runtime-links.txt')
RUNTIME_KEYS = ('User', 'Entrypoint', 'Cmd', 'WorkingDir', 'ExposedPorts', 'Volumes', 'StopSignal', 'Healthcheck',
                'Env', 'Shell')
SAME_LABELS = ('com.diva.qdrant.base-digest', 'com.diva.qdrant.base-reference', 'com.diva.qdrant.runtime-contract')
QDRANT = 'http://127.0.0.1:6333'
QDRANT_VERSION = '1.19.0'
QDRANT_READY_SECONDS = 180
STABLE_SECONDS = 10
# Compose stop_grace_period for Qdrant; every other Qdrant stop in the repository uses the same value.
STOP_SECONDS = 120
BACKUPS = Path('/home/orangepi/.local/state/diva-player/qdrant-dr-backups')
BACKUP_NAME = re.compile(r'^qdrant-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$')
# Jobs of a full run of main that build and test the images; scan() below looks for known
# vulnerabilities. A push whose pull request already passed skips them: start the workflow by hand
# on main then (gh workflow run deploy.yml).
CI_JOBS = ('changes', 'runtime_validation', 'operations', 'images / images', 'images / packages', 'CI result')
RUNTIME_LOCK = PIPELINE / 'ml_pipeline/.ml-runtime-use.lock'
GIB = 1024 ** 3
CONTRACT_UPDATES = ('qdrant_image_id', 'qdrant_image_scan_receipt_sha256', 'qdrant_source_commit',
                    'qdrant_dockerfile_sha256', 'player_commit', 'promotion_manifest_sha256')
GATE_TOKEN_SQL = "SELECT coalesce((SELECT value FROM sync_state WHERE key='diva_stateful_maintenance_gate'),'')"
MAINTENANCE_ROWS_SQL = ("SELECT count(*) FROM sync_state WHERE key IN "
                        "('diva_stateful_maintenance_gate','diva_stateful_maintenance_login_roles')")
FOREIGN_MARKERS = ('rolling-deployment-active', 'stateful-hardening-active', 'api-bridge-receipt.json')
GATE_ATTEMPTS = 60
# A gate script can wait on a catalog lock; give it longer than the controller's 300 s client timeout.
GATE_SCRIPT_SECONDS = 360
API_SLOTS = ('vocadb_api_a', 'vocadb_api_b')
PLAN_KEYS = {'kind', 'commit', 'date', 'ciRun', 'ciEvidence', 'candidate', 'production', 'dockerfileSha256',
             'packageCount', 'packageChanges'}
COMMIT = re.compile(r'[0-9a-f]{40}')
IMAGE_ID = re.compile(r'sha256:[0-9a-f]{64}')
SHA256 = re.compile(r'[0-9a-f]{64}')
DATE = re.compile(r'[0-9]{8}')
# Release values. configure() sets them from a checked plan; names keep the pattern of the 12/10 run.
ROOT = REV = CI = CI_RUN = ROLLBACK = SUFFIX = None
# OLD: running production image. CANDIDATE: exact image built and pre-scanned by qdrant-build-stage.py.
OLD = CANDIDATE = DOCKERFILE_SHA = PACKAGE_COUNT = None
# Old runtime-packages.tsv row -> new row: the only rows that may change.
PACKAGE_CHANGES = None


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


def package_row(value):
    """One runtime-packages.tsv row: package, source, version, source version, architecture."""
    return (isinstance(value, str) and '\n' not in value and '\r' not in value
            and len(value.split('\t')) == 5 and all(value.split('\t')))


def read_plan(data):
    """Parse and check a plan: every key is required and no other key is accepted."""
    require(isinstance(data, bytes) and len(data) <= 65536, 'Plan file is too large')
    try:
        plan = json.loads(data.decode('utf-8'), object_pairs_hook=unique_object, parse_constant=reject_constant)
    except ValueError as error:
        raise RuntimeError('Plan is not valid JSON: ' + str(error)) from None
    require(isinstance(plan, dict) and set(plan) == PLAN_KEYS, 'Plan keys must be exactly ' + ', '.join(sorted(PLAN_KEYS)))
    require(plan['kind'] == 'qdrant-refresh', 'Plan is not a Qdrant refresh plan')
    require(text(plan['commit'], COMMIT), 'Plan commit must be a full 40-digit lowercase commit ID')
    require(plan_date(plan['date']), 'Plan date must be a calendar date written YYYYMMDD')
    require(positive_int(plan['ciRun']), 'Plan ciRun must be a positive integer')
    require(evidence_path(plan['ciEvidence']), 'Plan ciEvidence must be a JSON file below ' + str(EVIDENCE))
    for key in ('candidate', 'production'):
        require(text(plan[key], IMAGE_ID), 'Plan ' + key + ' must be an image ID sha256:<64 hex>')
    require(plan['candidate'] != plan['production'], 'Plan candidate is the production image')
    require(text(plan['dockerfileSha256'], SHA256), 'Plan dockerfileSha256 must be a lowercase SHA-256')
    require(positive_int(plan['packageCount']), 'Plan packageCount must be a positive integer')
    changes = plan['packageChanges']
    require(isinstance(changes, list) and 0 < len(changes) <= plan['packageCount'],
            'Plan packageChanges must list between one and packageCount row changes')
    for change in changes:
        require(isinstance(change, list) and len(change) == 2 and all(package_row(row) for row in change),
                'Plan packageChanges must be [old row, new row] pairs of five tab-separated fields')
        require(change[0] != change[1] and change[0].split('\t')[0] == change[1].split('\t')[0],
                'Plan packageChanges must change the version of one package per pair')
    require(len({change[0] for change in changes}) == len(changes), 'Plan packageChanges repeats a row')
    return plan


def configure(plan):
    """Set the release values from a checked plan."""
    global ROOT, REV, CI, CI_RUN, ROLLBACK, SUFFIX, OLD, CANDIDATE, DOCKERFILE_SHA, PACKAGE_COUNT, PACKAGE_CHANGES
    REV = plan['commit']
    label = plan['date'] + '-' + REV[:7]
    ROOT = DEPLOY / ('qdrant-refresh-' + label)
    CI = Path(plan['ciEvidence'])
    CI_RUN = plan['ciRun']
    ROLLBACK = STABLE.split(':', 1)[0] + ':rollback-' + label
    SUFFIX = plan['date'] + '_' + REV[:7]
    OLD = plan['production']
    CANDIDATE = plan['candidate']
    DOCKERFILE_SHA = plan['dockerfileSha256']
    PACKAGE_COUNT = plan['packageCount']
    PACKAGE_CHANGES = {old: new for old, new in plan['packageChanges']}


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


def changed_packages():
    return ', '.join(sorted({row.split('\t')[0] for row in PACKAGE_CHANGES}))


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
    taken = {NAME + kind + SUFFIX for kind in ('_rollback_', '_failed_')} & set(current)
    require(not taken, 'Reserved container name already exists: ' + ', '.join(sorted(taken)))


def targets_healthy(current, qdrant_image):
    """Qdrant has no Docker healthcheck: it must be running, unpaused, on backend_default and on the expected
    image. PostgreSQL (writer gate) and both API slots (readiness after the swap) must be healthy."""
    qdrant = current[NAME]
    require(set(qdrant['NetworkSettings']['Networks']) == {'backend_default'} and qdrant['State']['Running']
            and not qdrant['State'].get('Paused') and qdrant['Image'] == qdrant_image, 'Unexpected Qdrant state')
    for name in ('vocadb_postgres', *API_SLOTS):
        require(current[name]['State']['Running'] and not current[name]['State'].get('Paused')
                and current[name]['State']['Health']['Status'] == 'healthy', 'Unexpected dependency health: ' + name)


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
    result.update(qdrant_image_id=prepared['image'], qdrant_image_scan_receipt_sha256=prepared['receipt'],
                  qdrant_source_commit=REV, qdrant_dockerfile_sha256=DOCKERFILE_SHA, player_commit=REV,
                  promotion_manifest_sha256=promotion_sha)
    require(list(result) == list(fields), 'Runtime contract keys changed')
    require({k for k in fields if fields[k] != result[k]} <= set(CONTRACT_UPDATES), 'Unexpected contract change')
    return result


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
        # Copy the address assignment as it is. Compose created Qdrant without a static address; pinning one
        # now would add a reservation that a dynamically addressed container could take first after a reboot.
        # The released address is the lowest free one, so Docker hands it back; apply requires that.
        if network.get('IPAMConfig'):
            networks[name]['IPAMConfig'] = copy.deepcopy(network['IPAMConfig'])
    return {**config, 'HostConfig': host, 'NetworkingConfig': {'EndpointsConfig': networks}}


def endpoint_aliases(item):
    """Configured aliases on backend_default, ignoring the container's own short-ID alias."""
    network = item['NetworkSettings']['Networks']['backend_default']
    return set(network.get('Aliases') or []) - {item['Id'][:12]}


def compatible(old, new):
    require(new['Os'] == 'linux' and new['Architecture'] == 'arm64', 'Candidate platform mismatch')
    for key in RUNTIME_KEYS:
        require(old['Config'].get(key) == new['Config'].get(key), 'Runtime default changed: ' + key)
    old_labels = old['Config'].get('Labels') or {}
    labels = new['Config'].get('Labels') or {}
    for key in SAME_LABELS:
        require(old_labels.get(key) and old_labels[key] == labels.get(key), 'Qdrant base contract changed: ' + key)
    require(labels.get('com.diva.qdrant.dockerfile-sha256') == DOCKERFILE_SHA, 'Dockerfile provenance label differs')
    require(labels.get('org.opencontainers.image.revision') == REV, 'Revision label differs')
    require(new['Config'].get('User') == '1000:1000', 'Candidate is not rootless')


def evidence(image_id):
    """Read /usr/share/diva-qdrant from a created (never started, network-less) container."""
    name = 'diva-qdrant-evidence-' + secrets.token_hex(4)
    call(['docker', 'create', '--name', name, '--network', 'none', image_id])
    try:
        archive = call(['docker', 'cp', name + ':/usr/share/diva-qdrant', '-'], timeout=120)
    finally:
        subprocess.run(['docker', 'rm', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
    files = {}
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        for member in tar.getmembers():
            if member.isfile():
                files[member.name.split('/', 1)[1]] = tar.extractfile(member).read()
    return files


def compare_evidence(old, new):
    require(set(old) == set(new), 'Runtime evidence file set changed')
    for name in SAME_EVIDENCE:
        require(old.get(name) and old[name] == new[name], 'Runtime evidence changed: ' + name)
    old_rows = old['runtime-packages.tsv'].decode().splitlines()
    new_rows = new['runtime-packages.tsv'].decode().splitlines()
    require(len(old_rows) == PACKAGE_COUNT and all(old_rows.count(row) == 1 for row in PACKAGE_CHANGES),
            'Production package inventory differs')
    require(new_rows == [PACKAGE_CHANGES.get(row, row) for row in old_rows],
            'Candidate package inventory differs beyond ' + changed_packages())
    return new_rows


def qdrant_get(path, timeout=30):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(urllib.request.Request(QDRANT + path, headers={'Accept': 'application/json'}),
                     timeout=timeout) as response:
        require(response.status == 200, 'Qdrant request failed: ' + path)
        body = response.read(4 * 1024 * 1024 + 1)
    require(len(body) <= 4 * 1024 * 1024, 'Qdrant response is too large: ' + path)
    return body


def qdrant_json(path):
    value = json.loads(qdrant_get(path))
    require(isinstance(value, dict) and value.get('status') == 'ok', 'Qdrant request was not ok: ' + path)
    return value['result']


def qdrant_snapshot():
    """Version, collections (status, optimizer, points, full config) and aliases; comparable across restarts."""
    version = json.loads(qdrant_get('/')).get('version')
    names = sorted(c['name'] for c in qdrant_json('/collections')['collections'])
    collections = {}
    for name in names:
        info = qdrant_json('/collections/' + urllib.parse.quote(name, safe=''))
        collections[name] = {'status': info.get('status'), 'optimizer_status': info.get('optimizer_status'),
                             'points_count': info.get('points_count'), 'config': info.get('config')}
    aliases = sorted([a['alias_name'], a['collection_name']] for a in qdrant_json('/aliases')['aliases'])
    return {'version': version, 'collections': collections, 'aliases': aliases}


def healthy_snapshot(snapshot):
    return (snapshot['version'] == QDRANT_VERSION and bool(snapshot['collections'])
            and all(c['status'] == 'green' and c['optimizer_status'] == 'ok' and isinstance(c['points_count'], int)
                    for c in snapshot['collections'].values()))


def stable_snapshot(attempts=12, pause=STABLE_SECONDS):
    """Two equal healthy snapshots STABLE_SECONDS apart: no writer or optimizer is still changing the data."""
    previous = None
    for _ in range(attempts):
        current = qdrant_snapshot()
        if healthy_snapshot(current) and current == previous:
            return current
        previous = current
        time.sleep(pause)
    raise RuntimeError('Qdrant did not settle into a stable healthy state')


def wait_qdrant(expected=None, seconds=QDRANT_READY_SECONDS):
    """Wait for readiness. With an expected snapshot, wait until the restarted service reports exactly it;
    without one (rollback), readiness of the expected version is enough."""
    limit = time.monotonic() + seconds
    last = None
    while time.monotonic() < limit:
        try:
            qdrant_get('/readyz', timeout=10)
            last = qdrant_snapshot()
            if (expected is None and last['version'] == QDRANT_VERSION) or last == expected:
                return last
        except (OSError, ValueError, KeyError, TypeError, RuntimeError, http.client.HTTPException):
            pass
        time.sleep(2)
    if last is not None:
        save('qdrant.last-observed.json', last)
    raise RuntimeError('Qdrant did not return to the expected state')


def latest_backup():
    """The newest complete weekly backup generation; recorded so a volume loss has a known restore point."""
    runs = sorted(p for p in BACKUPS.iterdir() if BACKUP_NAME.fullmatch(p.name) and p.is_dir() and not p.is_symlink())
    require(runs, 'No Qdrant backup generation exists')
    manifest = runs[-1] / 'manifest.json'
    value = json.loads(manifest.read_text())
    require(value.get('status') == 'complete' and value.get('runId') == runs[-1].name, 'Latest Qdrant backup is incomplete')
    return {'runId': runs[-1].name, 'completedAt': value.get('completedAt'), 'manifestSha256': file_digest(manifest)[0]}


@contextmanager
def backup_quiet():
    """Hold the weekly backup's own flock so no backup snapshots Qdrant while it is replaced. A running backup
    makes apply refuse before anything changes; a backup that starts meanwhile blocks until apply ends.
    The lock file belongs to the backup job: open it without creating it."""
    import fcntl
    fd = os.open(BACKUPS / '.backup.lock', os.O_RDONLY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('A Qdrant backup is running; retry after it completes') from None
        require(not any(p.name.endswith('.partial') for p in BACKUPS.iterdir()), 'An unfinished Qdrant backup remains')
        yield
    finally:
        os.close(fd)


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


def scan(image_id, verify=False):
    report = ROOT / 'qdrant-report.json'
    receipt = ROOT / 'qdrant-receipt.json'
    cache = ROOT / 'scan-cache'
    args = ['/usr/bin/python3', '-I', '-B', str(ROOT / 'source/scripts/validate-container-image-scan.py'),
            'verify' if verify else 'validate', '--service', SERVICE, '--expected-image-id', image_id,
            '--expected-architecture', 'arm64', '--expected-os', 'linux', '--expected-os-family', 'debian',
            '--report', str(report), '--receipt', str(receipt), '--db-metadata', str(cache / 'db/metadata.json'),
            '--db', str(cache / 'db/trivy.db')]
    if verify:
        args += ['--expected-receipt-sha256', load('prepared.json')['receipt']]
    else:
        start = now()
        call([TRIVY, 'image', '--config', str(ROOT / 'trivy.yaml'), '--cache-dir', str(cache), '--ignorefile',
              str(ROOT / 'ignore'), '--skip-db-update', '--image-src', 'docker', '--scanners', 'vuln',
              '--severity', 'HIGH,CRITICAL', '--list-all-pkgs', '--format', 'json', '--output', str(report),
              '--exit-code', '1', '--timeout', '30m', image_id], timeout=1800)
        args += ['--inventory-bound', f'os-pkgs:debian:{PACKAGE_COUNT}:{PACKAGE_COUNT}:1', '--scanner-version', '0.74.0',
                 '--scanner-sha256', TRIVY_SHA, '--scan-started-at', start, '--scan-completed-at', now()]
    result = json.loads(call(args, timeout=300))
    require(result['ok'] is True and result.get('highCriticalCount', 0) == 0, 'Scan receipt failed')
    return digest(receipt.read_bytes())


def free_bytes():
    disk = os.statvfs(ROOT.parent)
    return disk.f_bavail * disk.f_frsize


def capacity(scan_db=True):
    """No builds run here: keep the backup reserve, 8 GiB margin and, before a scan, 3 GiB for its DB."""
    report = json.loads(subprocess.check_output(['runuser', '-u', 'orangepi', '--', str(PIPELINE / 'ml_pipeline/.venv/bin/python'),
                                                '-B', str(PIPELINE / 'report_sbc_capacity.py')], timeout=120))
    require(report['status'] == 'success', 'Capacity requirements unknown')
    required = report['requiredFreeBytes'] + 8 * GIB + (3 * GIB if scan_db else 0)
    free = free_bytes()
    require(free >= required, 'Insufficient space for scan and operational reserves')
    return {'freeBytes': free, 'requiredFreeBytes': required, 'backupRequiredBytes': report['requiredFreeBytes'],
            'builds': False, 'checkedAt': now()}


def fresh_scans():
    """Download one scan DB and scan the candidate against it (the receipt is valid for one hour)."""
    require(digest(Path(TRIVY).read_bytes()) == TRIVY_SHA, 'Scanner identity mismatch')
    (ROOT / 'scan-cache').mkdir(mode=0o700)
    call([TRIVY, 'image', '--cache-dir', str(ROOT / 'scan-cache'), '--download-db-only'], timeout=1800)
    return scan(CANDIDATE)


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
    call(['tar', '-x', '-C', str(source)], input=call(git + ['archive', REV, 'scripts', 'backend/qdrant']))
    require(digest((source / 'backend/qdrant/Dockerfile').read_bytes()) == DOCKERFILE_SHA, 'Reviewed source attestation differs')
    before = containers()
    targets_healthy(before, OLD)
    reserved_names_free(before)
    require(admin_query(admin_user(before['vocadb_postgres']), MAINTENANCE_ROWS_SQL) == '0',
            'A maintenance writer gate or login-role record already exists')
    contract = CONTRACT.read_bytes()
    fields = parse_contract(contract.decode())
    require(fields['status'] == 'completed' and fields['qdrant_stable_tag'] == STABLE
            and fields['qdrant_image_id'] == before[NAME]['Image'] == image(STABLE)['Id'] == OLD,
            'Current runtime contract or tags differ')
    require(image_absent(ROLLBACK), 'Rollback tag already exists: ' + ROLLBACK)
    environment = ENV.read_bytes()
    save('containers.before.json', before)
    atomic(ROOT / 'contract.before', contract)
    old = image(OLD)
    candidate = image(CANDIDATE)
    require(candidate['Id'] == CANDIDATE, 'Candidate identity mismatch')
    compatible(old, candidate)
    packages = compare_evidence(evidence(OLD), evidence(CANDIDATE))
    snapshot = qdrant_snapshot()
    require(healthy_snapshot(snapshot), 'Qdrant is not healthy before the refresh')
    save('qdrant.prepare.json', snapshot)
    backup = latest_backup()
    controller()[1].api_ready()
    atomic(ROOT / 'trivy.yaml', b'{}\n')
    atomic(ROOT / 'ignore', b'')
    receipt = fresh_scans()
    save('prepared.json', {'revision': REV, 'image': CANDIDATE, 'receipt': receipt, 'old': OLD, 'packages': packages,
                           'environmentSha256': digest(environment), 'contractBeforeSha': digest(contract),
                           'backup': backup, 'dockerfileSha256': DOCKERFILE_SHA, 'createdAt': now()})
    print(json.dumps({'prepared': True, 'image': CANDIDATE, 'receipt': receipt, 'backup': backup}), flush=True)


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


def gate_scripts_running(token):
    """psql processes of this run's gate or release script, seen from the host PID namespace. Killing the
    docker exec client does not stop psql inside the container, so a script can still commit afterwards.
    Only these scripts carry the run's secret token on their command line."""
    needle = ('token=' + token).encode()
    found = []
    for proc in Path('/proc').iterdir():
        if not proc.name.isdigit():
            continue
        try:
            args = (proc / 'cmdline').read_bytes().split(b'\0')
        except OSError:
            continue
        if args and args[0].rsplit(b'/', 1)[-1] == b'psql' and needle in args:
            found.append(int(proc.name))
    return found


def settled_token(ctl, seconds=GATE_SCRIPT_SECONDS, pause=2):
    """The gate token once no gate script of this run can still change it; None if PostgreSQL cannot answer.
    psql exits only after COMMIT or ROLLBACK is acknowledged, or after its transaction is lost."""
    limit = time.monotonic() + seconds
    while gate_scripts_running(ctl.state['gateToken']):
        require(time.monotonic() < limit,
                'A writer-gate script of this run is still running; nothing was changed. Run recover again after it ends')
        time.sleep(pause)
    return held_token(ctl)


def release_gate(ctl, attempts=GATE_ATTEMPTS, pause=2):
    """Release this run's gate, retrying like acquire_gate. A refused release is one rolled-back transaction
    (for example while the API holds the recommendation-publication lock); a missing token means it committed."""
    for attempt in range(attempts):
        try:
            ctl.gate('vocadb_postgres', release=True)
            return
        except (RuntimeError, subprocess.SubprocessError):
            token = settled_token(ctl)
            if token is not None and token != ctl.state['gateToken']:
                return
            if attempt == attempts - 1:
                raise
            time.sleep(pause)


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


def give_back_prepared_gate(ctl):
    """Nothing has changed yet: release this run's gate if it holds it, after any gate script still running
    has ended. Raises if that cannot be confirmed."""
    token = settled_token(ctl)
    require(token is not None, 'PostgreSQL did not answer; the writer gate state is unknown')
    if token == ctl.state['gateToken']:
        release_gate(ctl)


def baseline_or_stay_prepared(ctl):
    """Record the gated baseline while the run is still 'prepared'. Nothing has changed yet, so a failure
    gives this run's gate back and keeps the run retryable; if that cannot be confirmed, recover is needed."""
    try:
        expected = stable_snapshot()
        save('qdrant.before.json', expected)
        return expected
    except BaseException:
        try:
            give_back_prepared_gate(ctl)
        except BaseException:
            ctl.mark('recovery-required')
        raise


def gate_or_stay_prepared(ctl):
    """Gate writers while the run is still 'prepared'. A failure releases this run's own gate when it is
    held, so the run stays retryable; if that cannot be confirmed the run needs an explicit recover."""
    try:
        acquire_gate(ctl)
    except BaseException:
        try:
            give_back_prepared_gate(ctl)
        except BaseException:
            ctl.mark('recovery-required')
        raise


def effective_phase(state):
    """after_apply_failure marks 'recovery-required' first; the failing phase is then the previous one."""
    phase = state.get('phase')
    return state.get('previousPhase') if phase == 'recovery-required' else phase


def recover(ctl, before=None):
    require(ctl.state.get('phase') not in (None, 'prepared', 'completed', 'rolled-back'),
            'Nothing to roll back in phase ' + str(ctl.state.get('phase')))
    before = before or load('containers.before.json')
    prepared = load('prepared.json')
    old = before[NAME]
    if ctl.state.get('phase') == 'rolling-back':
        # An earlier recover already began. Its own steps may have released the gate and restarted the old
        # container, so neither the publication shortcut nor the settling stop below may act on that.
        failed = ctl.state['failedPhase']
    else:
        failed = effective_phase(ctl.state)
        if failed == 'publishing-contract':
            # The release SQL runs only after the contract is written. While this run holds the gate nobody
            # else can take it, so if its token is gone (empty, or a later pipeline gate) the release committed
            # and writers ran on the new runtime: never roll back. Wait for a release still in flight first.
            token = settled_token(ctl)
            require(token is not None, 'PostgreSQL did not answer; nothing was changed')
            if token != ctl.state['gateToken']:
                ctl.mark('completed', completedAt=now(), image=prepared['image'], completedAfterError=True)
                print(json.dumps({'status': 'completed', 'image': prepared['image'], 'completedAfterError': True}), flush=True)
                return
        ctl.mark('rolling-back', failedPhase=failed)
    try:
        try:
            live = inspect(NAME)
        except RuntimeError:
            live = None
        if live and live['Id'] != old['Id']:
            require(live['Image'] == prepared['image'], 'Unknown replacement; preserve everything')
            call(['docker', 'stop', '--time', str(STOP_SECONDS), live['Id']], timeout=STOP_SECONDS + 30)
            call(['docker', 'rename', live['Id'], NAME + '_failed_' + SUFFIX])
            call(['docker', 'network', 'disconnect', 'backend_default', live['Id']])
        current = inspect(old['Id'])
        if (failed == 'qdrant-replacing' and current['State']['Running']
                and current['State'].get('StartedAt') == old['State'].get('StartedAt')):
            # Still the original run: apply's stop may be in flight. Let it finish so the old container is not
            # seen running here and then exit right after. A run restarted by an earlier recover is left alone.
            call(['docker', 'stop', '--time', str(STOP_SECONDS), old['Id']], timeout=STOP_SECONDS + 30)
        current = inspect(old['Id'])
        if current['Name'] != '/' + NAME:
            call(['docker', 'rename', old['Id'], NAME])
        if 'backend_default' not in current['NetworkSettings']['Networks']:
            network = old['NetworkSettings']['Networks']['backend_default']
            args = ['docker', 'network', 'connect']
            # Reconnect with the original assignment: static only if it was static.
            ipam = network.get('IPAMConfig') or {}
            if ipam.get('IPv4Address'):
                args += ['--ip', ipam['IPv4Address']]
            if ipam.get('IPv6Address'):
                args += ['--ip6', ipam['IPv6Address']]
            for alias in sorted(endpoint_aliases(old)):
                args += ['--alias', alias]
            call(args + ['backend_default', old['Id']])
        if not inspect(old['Id'])['State']['Running']:
            call(['docker', 'start', old['Id']])
        # Restore the published identity first so a slow Qdrant start cannot leave the new tag or contract.
        call(['docker', 'tag', prepared['old'], STABLE])
        atomic(CONTRACT, (ROOT / 'contract.before').read_bytes())
        wait_qdrant()
        # Qdrant is back and the API never writes to it. Resume the API before releasing: a slot paused in the
        # middle of a request can hold the recommendation-publication lock that the release needs.
        ctl.resume_api()
        token = settled_token(ctl)
        require(token is not None, 'PostgreSQL did not answer; the writer gate was left as it is')
        if token == ctl.state['gateToken']:
            ctl.mark('rolling-back', releaseAttempted=True)
            release_gate(ctl)
            ctl.mark('rolling-back', writerGateReleased=True)
        elif ctl.state.get('releaseAttempted'):
            # Only this run's release removes its token: an earlier recover's release committed after its
            # caller gave up.
            ctl.mark('rolling-back', writerGateReleased=True)
        # A foreign gate is never touched: it can only exist if this run never gated writers, or after this
        # rollback released its own gate (recorded above).
        released = bool(ctl.state.get('writerGateReleased'))
    finally:
        # The API never writes to Qdrant; whatever happened above, do not leave the public site paused.
        ctl.resume_api()
    # Rollback needs a serving API, not the data smoke that the forward path requires.
    ctl.api_ready(smoke=False)
    # The API reaches Qdrant by alias; record the address so a changed one is visible.
    address = inspect(old['Id'])['NetworkSettings']['Networks']['backend_default'].get('IPAddress')
    ctl.mark('rolled-back', completedAt=now(), writerGateReleased=released,
             foreignGatePresent=bool(token) and token != ctl.state['gateToken'], qdrantAddress=address,
             sameAddress=address == old['NetworkSettings']['Networks']['backend_default']['IPAddress'])
    print(json.dumps({'status': 'rolled-back', 'writerGateReleased': released, 'qdrantAddress': address}), flush=True)


def release_prepared_gate(ctl):
    """An interrupted gate attempt may leave this run's own gate while the run is still 'prepared'."""
    held = settled_token(ctl)
    require(held is not None, 'PostgreSQL did not answer; nothing was changed')
    require(held == ctl.state['gateToken'], 'Nothing to recover: apply never changed anything; run apply or rescan')
    release_gate(ctl)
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


def after_apply_failure(ctl, released, image_id, before):
    """Record the outcome of a failed apply; the caller re-raises."""
    # psql may have committed the release before its answer was lost; the token is then gone.
    if not released and ctl.state.get('phase') == 'publishing-contract':
        token = held_token(ctl)
        released = token is not None and token != ctl.state['gateToken']
    if released:
        # Writers are open on the new runtime and the contract is published: never roll back.
        if ctl.state.get('phase') != 'completed':
            ctl.mark('completed', completedAt=now(), image=image_id, completedAfterError=True)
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
                 apiSlotIds={n: before[n]['Id'] for n in API_SLOTS})
    require(ctl.state['phase'] == 'prepared', 'Apply is single-use; inspect/recover instead')
    with maintenance_locks(ctl), backup_quiet():
        require(not any((ROOT.parent / n).exists() for n in FOREIGN_MARKERS), 'Another deployment is active')
        require(CONTRACT.read_bytes() == (ROOT / 'contract.before').read_bytes(), 'Runtime contract changed')
        current = containers()
        require({n: baseline(c) for n, c in current.items()} == {n: baseline(c) for n, c in before.items()}, 'Container baseline changed')
        targets_healthy(current, prepared['old'])
        reserved_names_free(current)
        fields = parse_contract(CONTRACT.read_text())
        projection = digest(cut.encoded(ctl.compose()))
        require(projection == fields['stateful_compose_projection_sha256'], 'Stateful Compose projection changed')
        require(digest(ENV.read_bytes()) == prepared['environmentSha256'], 'Production environment changed')
        require(image(CANDIDATE)['Id'] == CANDIDATE and prepared['image'] == CANDIDATE, 'Candidate image missing or changed')
        scan(CANDIDATE, True)
        require(image(STABLE)['Id'] == prepared['old'], 'Current image tag changed')
        # A failed earlier attempt may already have bound the exact old image.
        require(image_absent(ROLLBACK) or image(ROLLBACK)['Id'] == prepared['old'], 'Rollback tag conflicts: ' + ROLLBACK)
        held = ctl.query('vocadb_postgres', GATE_TOKEN_SQL)
        require(held in ('', ctl.state['gateToken']), 'Another maintenance writer gate is active')
        if not held:
            require(ctl.query('vocadb_postgres', MAINTENANCE_ROWS_SQL) == '0', 'A maintenance login-role record remains')
        save('capacity-apply.json', capacity(scan_db=False))
        save('backup-apply.json', latest_backup())
        require(healthy_snapshot(qdrant_snapshot()), 'Qdrant is not healthy before the refresh')
        # The swap ends with the same readiness, health and smoke check; a state that already fails it
        # (for example stale discovery quality) must stop here instead of causing two pointless restarts.
        ctl.api_ready()
        gate_or_stay_prepared(ctl)
        expected = baseline_or_stay_prepared(ctl)
        released = False
        try:
            ctl.mark('writers-gated')
            if image_absent(ROLLBACK):
                call(['docker', 'tag', prepared['old'], ROLLBACK])
            require(image(ROLLBACK)['Id'] == prepared['old'], 'Rollback tag conflicts: ' + ROLLBACK)
            for name in ctl.state['apiSlotIds']:
                call(['docker', 'pause', before[name]['Id']])
            ctl.mark('api-paused', outageStartedAt=now())
            old = before[NAME]
            ctl.mark('qdrant-replacing')
            # SIGTERM lets Qdrant flush its WAL within the Compose stop grace period.
            call(['docker', 'stop', '--time', str(STOP_SECONDS), old['Id']], timeout=STOP_SECONDS + 30)
            call(['docker', 'rename', old['Id'], NAME + '_rollback_' + SUFFIX])
            call(['docker', 'network', 'disconnect', 'backend_default', old['Id']])
            conn = cut.Engine()
            conn.request('POST', '/v1.47/containers/create?name=' + NAME,
                         json.dumps(payload(old, CANDIDATE, image(CANDIDATE)['Config'].get('Labels') or {})),
                         {'Content-Type': 'application/json'})
            response = conn.getresponse()
            data = response.read()
            conn.close()
            require(response.status == 201, 'Replacement create rejected')
            cid = json.loads(data)['Id']
            ctl.mark('qdrant-created', qdrantId=cid)
            call(['docker', 'start', cid])
            observed = wait_qdrant(expected)
            save('qdrant.after.json', observed)
            live = inspect(NAME)
            require(live['Id'] == cid and live['Image'] == CANDIDATE, 'Replacement identity differs')
            require(live['Mounts'] == old['Mounts'], 'Qdrant mounts changed')
            require(live['HostConfig']['PortBindings'] == old['HostConfig']['PortBindings']
                    and live['HostConfig']['RestartPolicy'] == old['HostConfig']['RestartPolicy'], 'Qdrant ports or restart policy changed')
            require(live['NetworkSettings']['Networks']['backend_default']['IPAddress']
                    == old['NetworkSettings']['Networks']['backend_default']['IPAddress'], 'Qdrant IP changed')
            require(endpoint_aliases(live) == endpoint_aliases(old), 'Qdrant aliases changed')
            runtime = module('sbc-runtime-contract')
            require(runtime.runtime_fingerprint(live) == runtime.runtime_fingerprint(old), 'Qdrant runtime configuration changed')
            call(['docker', 'tag', CANDIDATE, STABLE])
            ctl.mark('qdrant-running')
            ctl.resume_api()
            ctl.api_ready()
            for name, item in before.items():
                if name != NAME:
                    require(baseline(inspect(name)) == baseline(item), 'Unrelated container changed: ' + name)
            require(image(STABLE)['Id'] == CANDIDATE, 'Stable tag was not promoted')
            require(digest(cut.encoded(ctl.compose())) == projection, 'Stateful Compose projection changed')
            save('promotion.json', {'oldContractSha': prepared['contractBeforeSha'], 'image': CANDIDATE,
                                    'receipt': prepared['receipt'], 'rollbackTag': ROLLBACK, 'oldImage': prepared['old'],
                                    'backup': load('backup-apply.json'), 'sameVolume': True,
                                    'qdrantBeforeSha256': digest((ROOT / 'qdrant.before.json').read_bytes()),
                                    'completedAt': now()})
            ctl.mark('publishing-contract')
            atomic(CONTRACT, encode_contract(updated_contract(fields, prepared, digest((ROOT / 'promotion.json').read_bytes()))))
            release_gate(ctl)
            released = True
            ctl.mark('completed', completedAt=now(), image=CANDIDATE)
        except BaseException:
            after_apply_failure(ctl, released, CANDIDATE, before)
            raise
    print(json.dumps({'status': 'completed', 'image': CANDIDATE}), flush=True)


def rescan():
    """Replace an expired scan receipt for a run that never gated writers (receipts are valid for one hour)."""
    require((ROOT / 'prepared.json').exists(), 'Run was not prepared')
    state = json.loads((ROOT / 'state.json').read_text()) if (ROOT / 'state.json').exists() else {}
    require(state.get('phase') in (None, 'prepared'), 'Rescan is only for a run that never gated writers')
    require(not any((ROOT.parent / n).exists() for n in ('deploy.lock', 'stateful-hardening.lock')), 'An operator holds the interlock')
    check_ci()
    check_source()
    prepared = load('prepared.json')
    require(image(CANDIDATE)['Id'] == CANDIDATE and prepared['image'] == CANDIDATE, 'Candidate image missing or changed')
    archive = ROOT / ('superseded-scan-' + time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()))
    archive.mkdir(mode=0o700)
    for kind in ('-report.json', '-receipt.json'):
        path = ROOT / ('qdrant' + kind)
        if path.exists():
            os.replace(path, archive / path.name)
    cache = ROOT / 'scan-cache'
    if cache.exists():
        # The superseded raw DB is only needed by the superseded receipt; free its space for the new one.
        (cache / 'db/trivy.db').unlink(missing_ok=True)
        os.replace(cache, archive / 'scan-cache')
    save('capacity-rescan.json', capacity())
    receipt = fresh_scans()
    prepared.update(receipt=receipt, rescannedAt=now(), supersededScans=[*prepared.get('supersededScans', []), archive.name])
    save('prepared.json', prepared)
    print(json.dumps({'rescanned': True, 'receipt': receipt}), flush=True)


def compact_scan_db():
    """Preserve the exact scan DB as gzip once the run is complete; the receipt keeps the raw payload hash."""
    raw = ROOT / 'scan-cache/db/trivy.db'
    target = raw.with_name('trivy.db.gz')
    if not raw.exists() and target.exists():
        return load('scan-db-compaction.json')
    database = json.loads((ROOT / 'qdrant-receipt.json').read_text())['database']
    expected = (database['dbSha256'], database['dbSize'])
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
    unchanged = []
    target = None
    for name, old in before.items():
        current = inspect(name)
        if name == NAME:
            require(current['Image'] == prepared['image'] and current['State']['Running'] and not current['State'].get('Paused'),
                    'Qdrant image or state differs')
            require(runtime.runtime_fingerprint(current) == runtime.runtime_fingerprint(old), 'Runtime configuration changed')
            require(current['Mounts'] == old['Mounts'], 'Mounts changed')
            require(current['HostConfig']['PortBindings'] == old['HostConfig']['PortBindings']
                    and current['HostConfig']['RestartPolicy'] == old['HostConfig']['RestartPolicy'], 'Ports or restart policy changed')
            require(current['NetworkSettings']['Networks']['backend_default']['IPAddress']
                    == old['NetworkSettings']['Networks']['backend_default']['IPAddress'], 'IP changed')
            require(inspect(old['Id'])['State']['Running'] is False, 'Old container still running')
            target = {'containerId': current['Id'], 'imageId': current['Image'], 'oldContainerRetained': old['Id']}
        else:
            require(baseline(current) == baseline(old) and not current['State'].get('Paused'), 'Unrelated container changed: ' + name)
            unchanged.append(name)
    require(image(STABLE)['Id'] == prepared['image'], 'Stable tag differs')
    require(image(ROLLBACK)['Id'] == prepared['old'], 'Rollback tag differs')
    contract = parse_contract(CONTRACT.read_text())
    require(contract == updated_contract(parse_contract((ROOT / 'contract.before').read_text()), prepared,
                                         digest((ROOT / 'promotion.json').read_bytes())), 'Runtime contract differs')
    require(not any((ROOT.parent / n).exists() for n in ('deploy.lock', 'stateful-hardening.lock', 'rolling-deployment-active',
                                                         'stateful-hardening-active')), 'Interlock remains')
    # Writers are open again, so counts may grow; the collection set, aliases, version and health must hold.
    snapshot = qdrant_snapshot()
    expected = load('qdrant.before.json')
    require(snapshot['version'] == QDRANT_VERSION and snapshot['aliases'] == expected['aliases']
            and set(snapshot['collections']) == set(expected['collections'])
            and all(c['status'] in ('green', 'yellow') for c in snapshot['collections'].values()),
            'Qdrant state differs after the refresh')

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
              'outageStartedAt': state['outageStartedAt'], 'target': target, 'unchangedContainers': sorted(unchanged),
              'stableTag': {STABLE: prepared['image']}, 'rollbackTag': {ROLLBACK: prepared['old']},
              'writerGateReleased': True, 'pipelineRoles': roles, 'gatewayServers': servers,
              'receipt': prepared['receipt'], 'scanDbCompaction': compaction, 'qdrant': snapshot,
              'backup': load('backup-apply.json'), 'operatorSha256': digest((ROOT / 'operator.py').read_bytes()),
              'planSha256': digest((ROOT / 'plan.json').read_bytes()),
              'contractSha256': digest(CONTRACT.read_bytes()), 'freeBytes': free_bytes()}
    output = ROOT / 'post-deployment-verification.json'
    require(not output.exists(), 'Verification already recorded')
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
