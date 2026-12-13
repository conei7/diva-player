#!/usr/bin/env python3
"""Build and pre-scan same-version PostgreSQL, migration client and gateway candidates for postgres-refresh.py.

Runs as the repository owner (docker group) from the clean SBC checkout. It does not touch running
containers, stable image tags, the runtime contract or any root-owned state. First run on 2026-12-09
for player e199ffe.

The build is described by a JSON plan:

  {"kind": "postgres-build-stage",
   "commit": "<40-hex main commit that the clean SBC checkout is on>",
   "date": "<YYYYMMDD for the candidate tags>",
   "packageCounts": {"postgres": <n>, "migrate": <n>, "gateway": <n>},
   "packages": {"postgres": {"<apk package>": "<exact version>", ...}, "migrate": {...}, "gateway": {...}}}

packageCounts are the exact Alpine inventory sizes that CI pins in .github/workflows/deploy.yml.
packages are the reviewed versions that the release brings in.

Usage (repository owner, not root):
  python3 -I -B /home/orangepi/diva-player/scripts/sbc-stateful/postgres-build-stage.py <build-plan.json>

The candidates are tagged diva-player-{postgres,postgres-migrate,api-gateway}:candidate-<date>-<commit7>.
Results go to ~/.local/state/diva-player/postgres-16.16-<commit7>/stage-summary.json; its images, df,
schema, bundle and md values go into the plan of postgres-refresh.py.
"""
import argparse
import datetime
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import time

HOME = Path('/home/orangepi')
PLAYER = HOME / 'diva-player'
PIPELINE = HOME / 'diva-data-pipeline'
TRIVY = Path('/usr/local/libexec/diva-player/trivy-0.74.0')
TRIVY_SHA = 'fed2c9ca7d27191ada34524b5eaf5216a845c6d6f3246143c3b475552ffe5358'
PGVECTOR_ARCHIVE_SHA = 'd076a3098010905fd60256649327809651f6288327db6413f0938305f62ea299'
PGVECTOR_COMMIT = '8ee86c96f0fd72390f890aa8a336fda6d3ab4c6c'
PATH_ENV = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
# component: (scan service, image repository, Dockerfile, context)
BUILDS = {
    'postgres': ('pgvector-runtime', 'diva-player-postgres', 'backend/database/Dockerfile.pgvector', 'backend/database'),
    'migrate': ('postgres-migrate-helper', 'diva-player-postgres-migrate', 'backend/database/Dockerfile.migrate',
                'backend/database'),
    'gateway': ('gateway', 'diva-player-api-gateway', 'backend/api-gateway/Dockerfile', 'backend/api-gateway'),
}
SANDBOX = ['--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true']
PLAN_KEYS = {'kind', 'commit', 'date', 'packageCounts', 'packages'}
COMMIT = re.compile(r'[0-9a-f]{40}')
DATE = re.compile(r'[0-9]{8}')
IMAGE_ID = re.compile(r'sha256:[0-9a-f]{64}')
APK_NAME = re.compile(r'[a-z0-9][a-z0-9+._-]*')
APK_VERSION = re.compile(r'[0-9][0-9A-Za-z.+_~]*-r[0-9]+')
# Release values. configure() sets them from a checked plan; names keep the pattern of the 12/09 stage.
REV = STAGE = None
# component: (scan service, exact Alpine package count, candidate tag, Dockerfile, context)
COMPONENTS = None
# component: {package: exact installed version}
PACKAGES = None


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


def read_plan(data):
    """Parse and check a build plan: every key is required and no other key is accepted."""
    require(isinstance(data, bytes) and len(data) <= 65536, 'Plan file is too large')
    try:
        plan = json.loads(data.decode('utf-8'), object_pairs_hook=unique_object, parse_constant=reject_constant)
    except ValueError as error:
        raise RuntimeError('Plan is not valid JSON: ' + str(error)) from None
    require(isinstance(plan, dict) and set(plan) == PLAN_KEYS, 'Plan keys must be exactly ' + ', '.join(sorted(PLAN_KEYS)))
    require(plan['kind'] == 'postgres-build-stage', 'Plan is not a PostgreSQL build stage plan')
    require(text(plan['commit'], COMMIT), 'Plan commit must be a full 40-digit lowercase commit ID')
    require(plan_date(plan['date']), 'Plan date must be a calendar date written YYYYMMDD')
    for key in ('packageCounts', 'packages'):
        require(isinstance(plan[key], dict) and set(plan[key]) == set(BUILDS),
                'Plan ' + key + ' must name exactly ' + ', '.join(BUILDS))
    for component in BUILDS:
        require(positive_int(plan['packageCounts'][component]), 'Plan packageCounts.' + component + ' must be a positive integer')
        packages = plan['packages'][component]
        require(isinstance(packages, dict) and 0 < len(packages) <= plan['packageCounts'][component],
                'Plan packages.' + component + ' must list between one and packageCounts packages')
        for name, version in packages.items():
            require(text(name, APK_NAME) and text(version, APK_VERSION),
                    'Plan packages.' + component + ' must map Alpine package names to exact versions such as 1.37.0-r31')
    return plan


def configure(plan):
    """Set the release values from a checked plan."""
    global REV, STAGE, COMPONENTS, PACKAGES
    REV = plan['commit']
    STAGE = HOME / ('.local/state/diva-player/postgres-16.16-' + REV[:7])
    COMPONENTS = {component: (service, plan['packageCounts'][component],
                              repository + ':candidate-' + plan['date'] + '-' + REV[:7], dockerfile, context)
                  for component, (service, repository, dockerfile, context) in BUILDS.items()}
    PACKAGES = {component: dict(plan['packages'][component]) for component in BUILDS}


def run(args, timeout=300, **kwargs):
    return subprocess.check_output(args, text=True, timeout=timeout, cwd=STAGE if STAGE.exists() else HOME,
                                   **kwargs).strip()


def classic_builder_env():
    # The rolling builds Web, API and gateway with BuildKit through the buildx plugin. The stateful
    # images stay on the classic builder, which also builds the audit stages before the target.
    return {**os.environ, 'DOCKER_BUILDKIT': '0'}


def builder_env(component):
    # The gateway mounts its vendored APKs with RUN --mount (TECH_DEBT 3-6), which only BuildKit reads.
    # No attestation manifests, so the candidate stays one image like the rolling's.
    if component == 'gateway':
        return {**os.environ, 'DOCKER_BUILDKIT': '1', 'BUILDX_NO_DEFAULT_ATTESTATIONS': '1'}
    return classic_builder_env()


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


def installed(image_id):
    database = run(['docker', 'run', *SANDBOX, '--entrypoint', '/bin/cat', image_id, '/lib/apk/db/installed'])
    result = {}
    for block in database.split('\n\n'):
        fields = dict(line.split(':', 1) for line in block.splitlines() if len(line) > 2 and line[1] == ':')
        if 'P' in fields:
            require(fields['P'] not in result, 'Duplicate installed package ' + fields['P'])
            result[fields['P']] = fields['V']
    return result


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


def build(component, df, schema, bundle, md):
    service, count, tag, dockerfile, context = COMPONENTS[component]
    args = ['docker', 'build', '--pull', '--iidfile', str(STAGE / (component + '-image-id')),
            '--label', 'org.opencontainers.image.revision=' + REV, '-f', str(STAGE / 'source' / dockerfile)]
    if component == 'postgres':
        args += ['--build-arg', 'DIVA_POSTGRES_DOCKERFILE_SHA256=' + df, '--build-arg', 'DIVA_POSTGRES_SCHEMA_SHA256=' + schema,
                 '--build-arg', 'DIVA_POSTGRES_SOURCE_BUNDLE_SHA256=' + bundle,
                 '--build-arg', 'DIVA_POSTGRES_BUILD_TIMESTAMP=' + now()]
    elif component == 'migrate':
        args += ['--build-arg', 'DIVA_POSTGRES_MIGRATE_DOCKERFILE_SHA256=' + md,
                 '--build-arg', 'DIVA_POSTGRES_MIGRATE_BUILD_TIMESTAMP=' + now()]
    metadata = STAGE / (component + '-build-metadata.json')
    if component == 'gateway':
        args += ['--metadata-file', str(metadata)]
    args += ['-t', tag, str(STAGE / 'source' / context)]
    with (STAGE / (component + '-build.log')).open('x') as log:
        subprocess.run(args, check=True, stdout=log, stderr=subprocess.STDOUT, timeout=5400, cwd=STAGE,
                       env=builder_env(component))
    built = {(STAGE / (component + '-image-id')).read_text().strip()}
    if component == 'gateway':
        # BuildKit's --iidfile names the config digest; with the containerd image store Docker names
        # the image by its manifest digest. Both come from this build's own metadata.
        reported = json.loads(metadata.read_text())
        built |= {reported.get(key) for key in ('containerimage.digest', 'containerimage.config.digest')}
    image_id = image(tag)['Id']
    require(IMAGE_ID.fullmatch(image_id or '') and image_id in built, 'Candidate tag does not bind the built image')
    return image_id


def smoke(postgres_id, migrate_id):
    name = 'diva-pg-smoke-' + REV[:7] + '-' + secrets.token_hex(4)
    password = secrets.token_hex(24)
    try:
        run(['docker', 'run', '--detach', '--name', name, '--network', 'none', '--read-only',
             '--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER',
             '--cap-add', 'SETGID', '--cap-add', 'SETUID', '--security-opt', 'no-new-privileges', '--pids-limit', '512',
             '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
             '--tmpfs', '/var/run/postgresql:rw,nosuid,nodev,size=16m,mode=3777,uid=999,gid=999',
             '--tmpfs', '/var/lib/postgresql/data:rw,nosuid,nodev,size=512m,mode=0700,uid=999,gid=999',
             '--env', 'POSTGRES_USER=vocadb', '--env', 'POSTGRES_PASSWORD=' + password,
             '--env', 'POSTGRES_DB=vocadb_recommender',
             '--health-cmd', 'pg_isready -U vocadb -d vocadb_recommender', '--health-interval', '2s',
             '--health-timeout', '5s', '--health-retries', '90', postgres_id])
        for _ in range(120):
            state = json.loads(run(['docker', 'inspect', name]))[0]['State']
            require(state['Running'], 'Smoke PostgreSQL exited')
            if state.get('Health', {}).get('Status') == 'healthy':
                break
            time.sleep(2)
        require(state.get('Health', {}).get('Status') == 'healthy', 'Smoke PostgreSQL did not become healthy')
        sql = ("SELECT current_setting('server_version') || '|' || "
               "(SELECT extversion FROM pg_extension WHERE extname='vector') || '|' || "
               "(SELECT count(*) FROM information_schema.tables WHERE table_schema='public')::text || '|' || "
               "('[1,2,3]'::vector <-> '[1,2,4]'::vector)::text")
        server = run(['docker', 'exec', name, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'vocadb', '-d',
                      'vocadb_recommender', '-Atqc', sql]).split('|')
        require(server[0] == '16.16' and server[1] == '0.8.6' and int(server[2]) > 0 and server[3] == '1',
                'Smoke PostgreSQL contract differs: ' + '|'.join(server))
        client = run(['docker', 'run', '--rm', '--network', 'container:' + name, '--read-only', '--cap-drop', 'ALL',
                      '--security-opt', 'no-new-privileges', '--pids-limit', '64',
                      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777',
                      '--env', 'PGHOST=127.0.0.1', '--env', 'PGPORT=5432', '--env', 'PGDATABASE=vocadb_recommender',
                      '--env', 'PGUSER=vocadb', '--env', 'PGPASSWORD=' + password, '--env', 'PGCONNECT_TIMEOUT=5',
                      migrate_id, '-X', '-v', 'ON_ERROR_STOP=1', '-Atqc', "SELECT current_setting('server_version')"])
        require(client == '16.16', 'Migration client smoke failed')
        return {'serverVersion': server[0], 'pgvector': server[1], 'publicTables': int(server[2]),
                'vectorDistance': server[3], 'migrationClient': client}
    finally:
        subprocess.run(['docker', 'rm', '--force', '--volumes', name], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL)


def scan(component, image_id):
    service, count, tag, dockerfile, context = COMPONENTS[component]
    cache = STAGE / 'scan-cache'
    environment = {'HOME': str(STAGE / 'scan-home'), 'PATH': PATH_ENV}
    started = now()
    with (STAGE / (component + '-scan.log')).open('x') as log:
        subprocess.run([str(TRIVY), 'image', '--config', str(STAGE / 'empty.yml'), '--ignorefile', str(STAGE / 'empty.ignore'),
                        '--cache-dir', str(cache), '--skip-db-update', '--image-src', 'docker', '--scanners', 'vuln',
                        '--severity', 'HIGH,CRITICAL', '--list-all-pkgs', '--format', 'json', '--output',
                        str(STAGE / (component + '-report.json')), '--exit-code', '1', '--timeout', '30m', image_id],
                       check=True, env=environment, stdout=log, stderr=subprocess.STDOUT, timeout=2400, cwd=STAGE)
    completed = now()
    result = json.loads(run(['python3', '-I', '-B', str(STAGE / 'source/scripts/validate-container-image-scan.py'),
                             'validate', '--service', service, '--expected-image-id', image_id,
                             '--expected-architecture', 'arm64', '--expected-os', 'linux', '--expected-os-family', 'alpine',
                             '--inventory-bound', f'os-pkgs:alpine:{count}:{count}:1',
                             '--report', str(STAGE / (component + '-report.json')),
                             '--receipt', str(STAGE / (component + '-receipt.json')),
                             '--db-metadata', str(cache / 'db/metadata.json'), '--db', str(cache / 'db/trivy.db'),
                             '--scanner-version', '0.74.0', '--scanner-sha256', TRIVY_SHA,
                             '--scan-started-at', started, '--scan-completed-at', completed], timeout=300))
    require(result['ok'] and result['highCriticalCount'] == 0 and result['packageCount'] == count, 'Scan receipt failed')
    return {'receiptSha256': sha_file(STAGE / (component + '-receipt.json')), 'packageCount': result['packageCount'],
            'highCriticalCount': result['highCriticalCount'], 'databaseSha256': result['databaseSha256']}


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
    for component, (service, count, tag, dockerfile, context) in COMPONENTS.items():
        require(absent(tag), 'Candidate tag already exists: ' + tag)
    require(sha_file(TRIVY) == TRIVY_SHA, 'Scanner identity mismatch')
    budget = capacity()
    STAGE.mkdir(mode=0o700)
    write_new('build-plan.json', plan)
    save('capacity-before.json', budget)
    archive = subprocess.check_output(git + ['archive', REV, 'scripts', 'backend/database', 'backend/api-gateway'],
                                      timeout=120)
    write_new('source.tar', archive)
    (STAGE / 'source').mkdir(mode=0o700)
    subprocess.run(['tar', '-x', '-C', str(STAGE / 'source')], input=archive, check=True, timeout=120)
    source = STAGE / 'source'
    df = sha_file(source / 'backend/database/Dockerfile.pgvector')
    schema = sha_file(source / 'backend/database/schema.sql')
    md = sha_file(source / 'backend/database/Dockerfile.migrate')
    attestation = (f'dockerfile.sha256={df}\npgvector.archive.sha256={PGVECTOR_ARCHIVE_SHA}\n'
                   f'pgvector.commit={PGVECTOR_COMMIT}\nschema.sha256={schema}\n').encode()
    write_new('postgres-source-bundle.attestation', attestation)
    bundle = sha_bytes(attestation)
    free_before_build = os.statvfs(HOME).f_bavail * os.statvfs(HOME).f_frsize
    images = {component: build(component, df, schema, bundle, md) for component in COMPONENTS}
    free_after_build = os.statvfs(HOME).f_bavail * os.statvfs(HOME).f_frsize
    details = {}
    for component, image_id in images.items():
        item = image(image_id)
        labels = item['Config'].get('Labels') or {}
        require(item['Os'] == 'linux' and item['Architecture'] == 'arm64', component + ' platform mismatch')
        require(labels.get('org.opencontainers.image.revision') == REV, component + ' revision label mismatch')
        packages = installed(image_id)
        require(len(packages) == COMPONENTS[component][1], (component, len(packages)))
        for name, version in PACKAGES[component].items():
            require(packages.get(name) == version, (component, name, packages.get(name), version))
        details[component] = {'imageId': image_id, 'tag': COMPONENTS[component][2], 'packageCount': len(packages),
                              'packages': PACKAGES[component]}
    postgres = image(images['postgres'])['Config']
    migrate = image(images['migrate'])['Config']
    require(postgres['Labels']['com.diva.postgres.dockerfile-sha256'] == df
            and postgres['Labels']['com.diva.postgres.schema-sha256'] == schema
            and postgres['Labels']['com.diva.postgres.source-bundle-sha256'] == bundle
            and postgres['Labels']['com.diva.postgres.pg-version'] == '16.16'
            and postgres['Labels']['com.diva.postgres.runtime-contract'] == 'alpine-root-init-su-exec-uid999-v1',
            'PostgreSQL source attestation differs')
    require(migrate['Labels']['com.diva.postgres-migrate.dockerfile-sha256'] == md
            and migrate['Labels']['com.diva.postgres-migrate.pg-version'] == '16.16'
            and migrate['Labels']['com.diva.postgres-migrate.runtime-contract'] == 'rootless-readonly-psql-client-v1'
            and migrate['User'] == '65534:65534' and migrate['Entrypoint'] == ['psql'],
            'Migration client attestation differs')
    require(run(['docker', 'run', *SANDBOX, '--entrypoint', 'postgres', images['postgres'], '--version'])
            == 'postgres (PostgreSQL) 16.16', 'PostgreSQL version differs')
    require(run(['docker', 'run', *SANDBOX, images['migrate'], '--version']) == 'psql (PostgreSQL) 16.16',
            'Migration client version differs')
    gateway_config = subprocess.check_output(['docker', 'run', *SANDBOX, '--entrypoint', 'cat', images['gateway'],
                                              '/usr/local/etc/haproxy/haproxy.cfg'], timeout=120)
    live_config = subprocess.check_output(['docker', 'exec', 'vocadb_api_gateway', 'cat',
                                           '/usr/local/etc/haproxy/haproxy.cfg'], timeout=120)
    require(gateway_config == live_config, 'Gateway configuration differs from the running gateway')
    smoke_result = smoke(images['postgres'], images['migrate'])
    write_new('empty.yml', '{}\n')
    write_new('empty.ignore', '')
    (STAGE / 'scan-home').mkdir(mode=0o700)
    (STAGE / 'scan-cache').mkdir(mode=0o700)
    with (STAGE / 'db-download.log').open('x') as log:
        subprocess.run([str(TRIVY), 'image', '--cache-dir', str(STAGE / 'scan-cache'), '--download-db-only'],
                       check=True, env={'HOME': str(STAGE / 'scan-home'), 'PATH': PATH_ENV}, stdout=log,
                       stderr=subprocess.STDOUT, timeout=1800, cwd=STAGE)
    scans = {component: scan(component, image_id) for component, image_id in images.items()}
    require(len({row['databaseSha256'] for row in scans.values()}) == 1, 'Scans used different databases')
    summary = {'revision': REV, 'createdAt': now(), 'images': details, 'scans': scans, 'smoke': smoke_result,
               'df': df, 'schema': schema, 'bundle': bundle, 'md': md,
               'freeBytesBeforeBuild': free_before_build, 'freeBytesAfterBuild': free_after_build,
               'buildCapacity': budget}
    save('stage-summary.json', summary)
    print(json.dumps(summary, sort_keys=True), flush=True)


if __name__ == '__main__':
    main()
