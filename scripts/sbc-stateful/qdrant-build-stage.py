#!/usr/bin/env python3
"""Build and pre-check a same-version Qdrant runtime candidate for qdrant-refresh.py.

Runs as the repository owner (docker group) from the clean SBC checkout. It does not touch the running
container, the stable image tag, the runtime contract or any root-owned state. It creates only a candidate
tag, short-lived containers that never join a production network, and files under its own stage directory.
First run on 2026-12-09 for player 6fed27e (glibc CVE-2026-136270 fix).

The build is described by a JSON plan:

  {"kind": "qdrant-build-stage",
   "commit": "<40-hex main commit that the clean SBC checkout is on>",
   "date": "<YYYYMMDD for the candidate tag>",
   "production": "sha256:<64 hex of the running image>",
   "dockerfileSha256": "<sha256 of backend/qdrant/Dockerfile at the commit>",
   "packageCount": <n>,
   "packageChanges": [["<old runtime-packages.tsv row>", "<new row of the same package>"]],
   "audit": {"busyboxBinarySha256": "<aarch64 value>", "contractSha256": "<aarch64 value>",
             "contractHelperSha256": "<sha256 of backend/qdrant/audit-contract.sh>"}}

packageCount is the exact Debian inventory size that CI pins in .github/workflows/deploy.yml. audit holds the
calibrated aarch64 values that backend/qdrant/Dockerfile itself enforces.

Usage (repository owner, not root):
  python3 -I -B /home/orangepi/diva-player/scripts/sbc-stateful/qdrant-build-stage.py <build-plan.json>

The candidate is tagged diva-player-qdrant:candidate-<date>-<commit7>. Results go to
~/.local/state/diva-player/qdrant-1.19.0-<commit7>/stage-summary.json; its imageId goes into the plan of
qdrant-refresh.py.
"""
import argparse
import datetime
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tarfile
import time
import urllib.request

HOME = Path('/home/orangepi')
PLAYER = HOME / 'diva-player'
PIPELINE = HOME / 'diva-data-pipeline'
TRIVY = Path('/usr/local/libexec/diva-player/trivy-0.74.0')
TRIVY_SHA = 'fed2c9ca7d27191ada34524b5eaf5216a845c6d6f3246143c3b475552ffe5358'
PATH_ENV = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
STABLE = 'diva-player-qdrant:v1.19.0-hardened-r1'
CONTAINER = 'vocadb_qdrant'
SERVICE = 'qdrant-runtime'
SAME_EVIDENCE = ('qdrant-binary.sha256', 'qdrant-config-tree.sha256', 'qdrant-config-files.sha256',
                 'ca-certificates-bundle.sha256', 'application-files.sha256', 'runtime-links.txt')
RUNTIME_KEYS = ('User', 'Entrypoint', 'Cmd', 'WorkingDir', 'ExposedPorts', 'Volumes', 'StopSignal', 'Healthcheck',
                'Env', 'Shell')
SAME_LABELS = ('com.diva.qdrant.base-digest', 'com.diva.qdrant.base-reference', 'com.diva.qdrant.runtime-contract')
SANDBOX = ['--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
           '--user', '1000:1000']
PLAN_KEYS = {'kind', 'commit', 'date', 'production', 'dockerfileSha256', 'packageCount', 'packageChanges', 'audit'}
# plan audit key: Dockerfile build argument
AUDIT_KEYS = {'busyboxBinarySha256': 'DIVA_BUSYBOX_BINARY_SHA256', 'contractSha256': 'DIVA_AUDIT_CONTRACT_SHA256',
              'contractHelperSha256': 'DIVA_AUDIT_CONTRACT_HELPER_SHA256'}
COMMIT = re.compile(r'[0-9a-f]{40}')
IMAGE_ID = re.compile(r'sha256:[0-9a-f]{64}')
SHA256 = re.compile(r'[0-9a-f]{64}')
DATE = re.compile(r'[0-9]{8}')
# Release values. configure() sets them from a checked plan; names keep the pattern of the 12/09 stage.
REV = STAGE = TAG = OLD_ID = DOCKERFILE_SHA = PACKAGE_COUNT = None
# classic_builder_env() keeps the legacy builder, which also builds the audit stages that precede
# the runtime target; they need the calibrated arm64 values that the Dockerfile itself enforces.
AUDIT_ARGS = None
# Old runtime-packages.tsv row -> new row: the only rows that may change; every other evidence file must
# stay byte-identical.
PACKAGE_CHANGES = None


def require(value, message):
    if not value:
        raise RuntimeError(message)


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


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


def package_row(value):
    """One runtime-packages.tsv row: package, source, version, source version, architecture."""
    return (isinstance(value, str) and '\n' not in value and '\r' not in value
            and len(value.split('\t')) == 5 and all(value.split('\t')))


def read_plan(data):
    """Parse and check a build plan: every key is required and no other key is accepted."""
    require(isinstance(data, bytes) and len(data) <= 65536, 'Plan file is too large')
    try:
        plan = json.loads(data.decode('utf-8'), object_pairs_hook=unique_object, parse_constant=reject_constant)
    except ValueError as error:
        raise RuntimeError('Plan is not valid JSON: ' + str(error)) from None
    require(isinstance(plan, dict) and set(plan) == PLAN_KEYS, 'Plan keys must be exactly ' + ', '.join(sorted(PLAN_KEYS)))
    require(plan['kind'] == 'qdrant-build-stage', 'Plan is not a Qdrant build stage plan')
    require(text(plan['commit'], COMMIT), 'Plan commit must be a full 40-digit lowercase commit ID')
    require(plan_date(plan['date']), 'Plan date must be a calendar date written YYYYMMDD')
    require(text(plan['production'], IMAGE_ID), 'Plan production must be an image ID sha256:<64 hex>')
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
    audit = plan['audit']
    require(isinstance(audit, dict) and set(audit) == set(AUDIT_KEYS), 'Plan audit must name exactly ' + ', '.join(AUDIT_KEYS))
    for key in AUDIT_KEYS:
        require(text(audit[key], SHA256), 'Plan audit.' + key + ' must be a lowercase SHA-256')
    return plan


def configure(plan):
    """Set the release values from a checked plan."""
    global REV, STAGE, TAG, OLD_ID, DOCKERFILE_SHA, PACKAGE_COUNT, AUDIT_ARGS, PACKAGE_CHANGES
    REV = plan['commit']
    STAGE = HOME / ('.local/state/diva-player/qdrant-1.19.0-' + REV[:7])
    TAG = STABLE.split(':', 1)[0] + ':candidate-' + plan['date'] + '-' + REV[:7]
    OLD_ID = plan['production']
    DOCKERFILE_SHA = plan['dockerfileSha256']
    PACKAGE_COUNT = plan['packageCount']
    AUDIT_ARGS = {'DIVA_AUDIT_ARCH': 'aarch64', **{AUDIT_KEYS[key]: plan['audit'][key] for key in AUDIT_KEYS}}
    PACKAGE_CHANGES = {old: new for old, new in plan['packageChanges']}


def changed_packages():
    return ', '.join(sorted({row.split('\t')[0] for row in PACKAGE_CHANGES}))


def run(args, timeout=300, **kwargs):
    return subprocess.check_output(args, text=True, timeout=timeout, cwd=STAGE if STAGE.exists() else HOME,
                                   **kwargs).strip()


def classic_builder_env():
    # The rolling builds Web, API and gateway with BuildKit through the buildx plugin. The stateful
    # images stay on the classic builder, which also builds the audit stages before the target.
    return {**os.environ, 'DOCKER_BUILDKIT': '0'}


def sha_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha_file(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def write_new(name, data, mode=0o600):
    fd = os.open(STAGE / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    with os.fdopen(fd, 'wb') as output:
        output.write(data if isinstance(data, bytes) else data.encode())
        output.flush()
        os.fsync(output.fileno())


def save(name, value):
    write_new(name, json.dumps(value, sort_keys=True, indent=2) + '\n')


def image(reference):
    return json.loads(run(['docker', 'image', 'inspect', reference]))[0]


def absent(reference):
    return subprocess.run(['docker', 'image', 'inspect', reference], stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL).returncode != 0


def capacity():
    report = json.loads(run([str(PIPELINE / 'ml_pipeline/.venv/bin/python'), '-B',
                             str(PIPELINE / 'report_sbc_capacity.py')], timeout=120))
    require(report.get('status') == 'success', 'Operation capacity report is unavailable')
    spec = importlib.util.spec_from_file_location('prune_sbc_scan_cache', PLAYER / 'scripts/prune-sbc-scan-cache.py')
    prune = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(prune)
    sizes = [image(ref)['Size'] for ref in ('diva-player-api:local', 'diva-player-api-gateway:local',
                                            'diva-player-web:local')]
    disk = os.statvfs(HOME)
    # Same formula as prune-sbc-scan-cache.py --check-build-capacity (backup + 8 GiB + build allowance).
    budget = prune.build_capacity_budget(report['requiredFreeBytes'], disk.f_bavail * disk.f_frsize, sizes)
    budget['checkedAt'] = now()
    require(budget['status'] == 'success', 'Insufficient free space for build plus backup and operational reserves')
    return budget


def evidence(image_id):
    """Read /usr/share/diva-qdrant from a created (never started, network-less) container."""
    name = 'diva-qdrant-evidence-' + secrets.token_hex(4)
    run(['docker', 'create', '--name', name, '--network', 'none', image_id])
    try:
        archive = subprocess.check_output(['docker', 'cp', name + ':/usr/share/diva-qdrant', '-'], timeout=120)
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
    return {'packages': new_rows, 'identical': list(SAME_EVIDENCE),
            'qdrantBinarySha256': new['qdrant-binary.sha256'].decode().strip()}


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


def http(port, method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(f'http://127.0.0.1:{port}{path}', data=data, method=method,
                                     headers={'Content-Type': 'application/json'})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=30) as response:
        require(response.status == 200, f'{method} {path} returned {response.status}')
        payload = response.read()
    return json.loads(payload) if payload[:1] in (b'{', b'[') else payload.decode()


def smoke(image_id):
    """Start the candidate like production (read-only root, rootless, tmpfs /tmp) on empty tmpfs storage."""
    name = 'diva-qdrant-smoke-' + REV[:7] + '-' + secrets.token_hex(4)
    try:
        run(['docker', 'run', '--detach', '--name', name, '--read-only', '--cap-drop', 'ALL',
             '--security-opt', 'no-new-privileges:true', '--user', '1000:1000', '--pids-limit', '512',
             '--memory', '1g', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
             '--tmpfs', '/qdrant/storage:rw,nosuid,nodev,size=256m,mode=0700,uid=1000,gid=1000',
             '--publish', '127.0.0.1::6333', image_id])
        port = run(['docker', 'port', name, '6333/tcp']).splitlines()[0].rsplit(':', 1)[1]
        ready = False
        for _ in range(60):
            require(json.loads(run(['docker', 'inspect', name]))[0]['State']['Running'], 'Smoke Qdrant exited')
            try:
                http(port, 'GET', '/readyz')
                ready = True
                break
            except OSError:
                time.sleep(1)
        require(ready, 'Smoke Qdrant did not become ready')
        version = http(port, 'GET', '/')['version']
        require(version == '1.19.0', 'Smoke Qdrant version differs: ' + version)
        http(port, 'PUT', '/collections/smoke', {'vectors': {'size': 4, 'distance': 'Cosine'}})
        http(port, 'PUT', '/collections/smoke/points?wait=true', {'points': [
            {'id': 1, 'vector': [1, 0, 0, 0]}, {'id': 2, 'vector': [0, 1, 0, 0]}, {'id': 3, 'vector': [0, 0, 1, 0]}]})
        hits = http(port, 'POST', '/collections/smoke/points/query', {'query': [0.1, 0.9, 0, 0], 'limit': 1})
        top = hits['result']['points'][0]['id']
        info = http(port, 'GET', '/collections/smoke')['result']
        require(top == 2 and info['points_count'] == 3 and info['status'] == 'green', 'Smoke Qdrant storage check failed')
        logs = subprocess.run(['docker', 'logs', name], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              timeout=60).stdout.decode(errors='replace')
        require(' ERROR ' not in logs and 'panicked' not in logs, 'Smoke Qdrant logged an error')
        return {'version': version, 'nearest': top, 'pointsCount': info['points_count'], 'status': info['status']}
    finally:
        subprocess.run(['docker', 'rm', '--force', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       timeout=60)


def trivy(image_id, report, exit_code):
    environment = {'HOME': str(STAGE / 'scan-home'), 'PATH': PATH_ENV}
    with (STAGE / (report + '.log')).open('x') as log:
        subprocess.run([str(TRIVY), 'image', '--config', str(STAGE / 'empty.yml'), '--ignorefile', str(STAGE / 'empty.ignore'),
                        '--cache-dir', str(STAGE / 'scan-cache'), '--skip-db-update', '--image-src', 'docker',
                        '--scanners', 'vuln', '--severity', 'HIGH,CRITICAL', '--list-all-pkgs', '--format', 'json',
                        '--output', str(STAGE / (report + '.json')), '--exit-code', exit_code, '--timeout', '30m',
                        image_id], check=True, env=environment, stdout=log, stderr=subprocess.STDOUT, timeout=2400, cwd=STAGE)


def scan(image_id):
    started = now()
    trivy(image_id, 'qdrant-report', '1')
    completed = now()
    cache = STAGE / 'scan-cache'
    result = json.loads(run(['python3', '-I', '-B', str(STAGE / 'source/scripts/validate-container-image-scan.py'),
                             'validate', '--service', SERVICE, '--expected-image-id', image_id,
                             '--expected-architecture', 'arm64', '--expected-os', 'linux', '--expected-os-family', 'debian',
                             '--inventory-bound', f'os-pkgs:debian:{PACKAGE_COUNT}:{PACKAGE_COUNT}:1',
                             '--report', str(STAGE / 'qdrant-report.json'), '--receipt', str(STAGE / 'qdrant-receipt.json'),
                             '--db-metadata', str(cache / 'db/metadata.json'), '--db', str(cache / 'db/trivy.db'),
                             '--scanner-version', '0.74.0', '--scanner-sha256', TRIVY_SHA,
                             '--scan-started-at', started, '--scan-completed-at', completed], timeout=300))
    require(result['ok'] and result['highCriticalCount'] == 0 and result['packageCount'] == PACKAGE_COUNT,
            'Scan receipt failed')
    return {'receiptSha256': sha_file(STAGE / 'qdrant-receipt.json'), 'packageCount': result['packageCount'],
            'highCriticalCount': result['highCriticalCount'], 'databaseSha256': result['databaseSha256']}


def production_findings():
    """Informational: the same DB against the running image shows what the candidate fixes."""
    trivy(OLD_ID, 'production-report', '0')
    report = json.loads((STAGE / 'production-report.json').read_text())
    return sorted({(v['VulnerabilityID'], v['PkgName'], v['InstalledVersion'], v.get('FixedVersion', ''), v['Severity'])
                   for result in report.get('Results') or [] for v in result.get('Vulnerabilities') or []})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('plan', help='build plan JSON')
    args = parser.parse_args()
    import pwd
    require(os.getuid() != 0 and pwd.getpwuid(os.getuid()).pw_name == 'orangepi', 'Run as the repository owner')
    plan = Path(args.plan).read_bytes()
    configure(read_plan(plan))
    os.umask(0o077)
    git = ['git', '-C', str(PLAYER)]
    require(run(git + ['rev-parse', 'HEAD']) == REV, 'Player checkout is not the reviewed revision')
    require(run(git + ['status', '--porcelain', '--untracked-files=no']) == '', 'Player checkout is dirty')
    require(run(git + ['ls-remote', 'origin', 'refs/heads/main']).split()[0] == REV, 'Main changed')
    require(not STAGE.exists(), 'Stage already exists')
    require(absent(TAG), 'Candidate tag already exists: ' + TAG)
    require(image(STABLE)['Id'] == OLD_ID, 'Stable Qdrant tag is not the reviewed production image')
    require(json.loads(run(['docker', 'inspect', CONTAINER]))[0]['Image'] == OLD_ID, 'Running Qdrant image differs')
    require(sha_file(TRIVY) == TRIVY_SHA, 'Scanner identity mismatch')
    budget = capacity()
    STAGE.mkdir(mode=0o700)
    write_new('build-plan.json', plan)
    save('capacity-before.json', budget)
    archive = subprocess.check_output(git + ['archive', REV, 'scripts', 'backend/qdrant'], timeout=120)
    write_new('source.tar', archive)
    source = STAGE / 'source'
    source.mkdir(mode=0o700)
    subprocess.run(['tar', '-x', '-C', str(source)], input=archive, check=True, timeout=120)
    require(sha_file(source / 'backend/qdrant/Dockerfile') == DOCKERFILE_SHA, 'Reviewed Dockerfile differs')
    helper = source / 'backend/qdrant/audit-contract.sh'
    require(sha_file(helper) == AUDIT_ARGS['DIVA_AUDIT_CONTRACT_HELPER_SHA256'], 'Audit contract helper differs')
    contract = subprocess.check_output(['/bin/sh', str(helper), 'aarch64', AUDIT_ARGS['DIVA_BUSYBOX_BINARY_SHA256']],
                                       timeout=60)
    require(sha_bytes(contract) == AUDIT_ARGS['DIVA_AUDIT_CONTRACT_SHA256'], 'Audit contract differs')
    free_before_build = os.statvfs(HOME).f_bavail * os.statvfs(HOME).f_frsize
    dangling_before = set(run(['docker', 'images', '--filter', 'dangling=true', '--format', '{{.ID}}']).split())
    args = ['docker', 'build', '--pull', '--iidfile', str(STAGE / 'qdrant-image-id'),
            '--label', 'org.opencontainers.image.revision=' + REV, '-f', str(source / 'backend/qdrant/Dockerfile'),
            '--target', 'runtime', '--build-arg', 'DIVA_QDRANT_DOCKERFILE_SHA256=' + DOCKERFILE_SHA,
            '--build-arg', 'DIVA_QDRANT_BUILD_TIMESTAMP=' + now()]
    for key, value in AUDIT_ARGS.items():
        args += ['--build-arg', key + '=' + value]
    args += ['-t', TAG, str(source / 'backend/qdrant')]
    with (STAGE / 'qdrant-build.log').open('x') as log:
        subprocess.run(args, check=True, stdout=log, stderr=subprocess.STDOUT, timeout=5400, cwd=STAGE,
                       env=classic_builder_env())
    image_id = (STAGE / 'qdrant-image-id').read_text().strip()
    require(image(TAG)['Id'] == image_id and image_id != OLD_ID, 'Candidate tag does not bind a new built image')
    free_after_build = os.statvfs(HOME).f_bavail * os.statvfs(HOME).f_frsize
    dangling = run(['docker', 'images', '--filter', 'dangling=true', '--format', '{{.ID}} {{.CreatedAt}} {{.Size}}'])
    old, new = image(OLD_ID), image(image_id)
    compatible(old, new)
    packages = compare_evidence(evidence(OLD_ID), evidence(image_id))
    old_version = run(['docker', 'run', *SANDBOX, OLD_ID, '--version'])
    new_version = run(['docker', 'run', *SANDBOX, image_id, '--version'])
    require(new_version == old_version and '1.19.0' in new_version, 'Qdrant version differs: ' + new_version)
    smoke_result = smoke(image_id)
    write_new('empty.yml', '{}\n')
    write_new('empty.ignore', '')
    (STAGE / 'scan-home').mkdir(mode=0o700)
    (STAGE / 'scan-cache').mkdir(mode=0o700)
    with (STAGE / 'db-download.log').open('x') as log:
        subprocess.run([str(TRIVY), 'image', '--cache-dir', str(STAGE / 'scan-cache'), '--download-db-only'],
                       check=True, env={'HOME': str(STAGE / 'scan-home'), 'PATH': PATH_ENV}, stdout=log,
                       stderr=subprocess.STDOUT, timeout=1800, cwd=STAGE)
    scan_result = scan(image_id)
    findings = production_findings()
    # The operator downloads its own DB; drop this raw copy (the receipt keeps its hash) to save space.
    (STAGE / 'scan-cache/db/trivy.db').unlink()
    summary = {'revision': REV, 'createdAt': now(), 'tag': TAG, 'imageId': image_id, 'oldImageId': OLD_ID,
               'dockerfileSha256': DOCKERFILE_SHA, 'labels': new['Config'].get('Labels'), 'evidence': packages,
               'version': new_version, 'smoke': smoke_result, 'scan': scan_result,
               'productionFindings': findings, 'freeBytesBeforeBuild': free_before_build,
               'freeBytesAfterBuild': free_after_build, 'newDanglingImages': [x for x in dangling.splitlines() if x.split()[0] not in dangling_before],
               'buildCapacity': budget}
    save('stage-summary.json', summary)
    print(json.dumps(summary, sort_keys=True), flush=True)


if __name__ == '__main__':
    main()
