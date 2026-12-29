import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readOperatorSource } from './sbc-operator-source.mjs';

const normalizeNewlines = text => text.replaceAll('\r\n', '\n');

// DbService is one partial class across Services/DbService*.cs.
const dbServiceDirectory = new URL('../backend/api/VocadbRecommender/Services/', import.meta.url);
const readDbService = async () => {
  const names = (await readdir(dbServiceDirectory))
    .filter(name => /^DbService(?:\.[A-Za-z]+)?\.cs$/u.test(name))
    .sort();
  assert.ok(names.includes('DbService.cs'), 'DbService.cs was not found');
  const parts = await Promise.all(names.map(name => readFile(new URL(name, dbServiceDirectory), 'utf8')));
  return parts.join('\n');
};
// One member of a C# class, from its signature through the closing brace at
// four spaces of indentation.
const memberOf = (source, signature) => {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `member not found: ${signature}`);
  assert.equal(source.indexOf(signature, start + signature.length), -1, `member is not unique: ${signature}`);
  const end = source.indexOf('\n    }\n', start);
  assert.ok(end > start, `end of member not found: ${signature}`);
  return source.slice(start, end + '\n    }'.length);
};

const [
  compose,
  gateway,
  nginx,
  deploy,
  program,
  healthEndpoints,
  songReadEndpoints,
  warmup,
  dbService,
  searchResponseCache,
  qdrantService,
  recommendService,
  digDiscoveryService,
  appsettings,
  workflow,
  apiProject,
  apiTestsProject,
  schema,
  modelGuardMigration,
  readinessProbeService,
  operationalHealthProbeService,
  runtimeTelemetryService,
  quickTunnelSync,
  quickTunnelSyncHelper,
  quickTunnelUnit,
  apiSettings,
  backendEnvExample,
  discoveryEligibleLookupMigration,
  ingressMiddleware,
  bulkheadMiddleware,
  startDevSbc,
  bulkheadProbe,
  qdrantDockerfile,
] = (await Promise.all([
  readFile(new URL('../backend/docker-compose.yml', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api-gateway/haproxy.cfg', import.meta.url), 'utf8'),
  readFile(new URL('../nginx.conf', import.meta.url), 'utf8'),
  readOperatorSource(fileURLToPath(new URL('./deploy-sbc-api-rolling.sh', import.meta.url))),
  readFile(new URL('../backend/api/VocadbRecommender/Program.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Endpoints/HealthEndpoints.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Endpoints/SongReadEndpoints.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/ApiWarmupService.cs', import.meta.url), 'utf8'),
  readDbService(),
  readFile(new URL('../backend/api/VocadbRecommender/Services/SearchResponseCache.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/QdrantService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/RecommendService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/DigDiscoveryService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/appsettings.json', import.meta.url), 'utf8'),
  readFile(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/VocadbRecommender.csproj', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender.Tests/VocadbRecommender.Tests.csproj', import.meta.url), 'utf8'),
  readFile(new URL('../backend/database/schema.sql', import.meta.url), 'utf8'),
  readFile(new URL('../backend/database/migrations/0017_discovery_quality_model_guard.sql', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/ApiReadinessProbeService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/ApiOperationalHealthProbeService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/ApiRuntimeTelemetryService.cs', import.meta.url), 'utf8'),
  readFile(new URL('./sync-quick-tunnel-to-cloudflare.sh', import.meta.url), 'utf8'),
  readFile(new URL('./sync-quick-tunnel-to-cloudflare.py', import.meta.url), 'utf8'),
  readFile(new URL('./diva-cloudflare-tunnel.service', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/appsettings.json', import.meta.url), 'utf8'),
  readFile(new URL('../backend/.env.example', import.meta.url), 'utf8'),
  readFile(new URL('../backend/database/migrations/0021_discovery_eligible_song_lookup.sql', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/PublicIngressSecurityMiddleware.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Middleware/ApiBulkheadMiddleware.cs', import.meta.url), 'utf8'),
  readFile(new URL('./start-dev-sbc.ps1', import.meta.url), 'utf8'),
  readFile(new URL('./probe-api-bulkhead.mjs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/qdrant/Dockerfile', import.meta.url), 'utf8'),
])).map(normalizeNewlines);
const staticHeaders = normalizeNewlines(await readFile(new URL('../public/_headers', import.meta.url), 'utf8'));
const sbcTrivyInstaller = normalizeNewlines(await readFile(
  new URL('./install-sbc-trivy.sh', import.meta.url),
  'utf8',
));
const [
  webDockerfile,
  apiDockerfile,
  gatewayDockerfile,
  postgresDockerfile,
  postgresMigrateDockerfile,
  webDockerignore,
  databaseDockerignore,
] = (await Promise.all([
  readFile(new URL('../Dockerfile.web', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/Dockerfile', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api-gateway/Dockerfile', import.meta.url), 'utf8'),
  readFile(new URL('../backend/database/Dockerfile.pgvector', import.meta.url), 'utf8'),
  readFile(new URL('../backend/database/Dockerfile.migrate', import.meta.url), 'utf8'),
  readFile(new URL('../.dockerignore', import.meta.url), 'utf8'),
  readFile(new URL('../backend/database/.dockerignore', import.meta.url), 'utf8'),
])).map(normalizeNewlines);
const alpineLock = JSON.parse(await readFile(new URL('../alpine-packages.lock.json', import.meta.url), 'utf8'));
const vendorList = async folder => normalizeNewlines(await readFile(
  new URL(`../${folder}/apk-packages.list`, import.meta.url),
  'utf8',
)).split('\n');
const [sdkContract, apiPackagesLock, apiTestPackagesLock] = await Promise.all([
  readFile(new URL('../global.json', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/packages.lock.json', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender.Tests/packages.lock.json', import.meta.url), 'utf8'),
]);

assert.match(compose, /api_a:/);
assert.match(compose, /api_b:/);
assert.match(compose, /api_gateway:/);
assert.ok((compose.match(/cap_drop:\s*\n\s+- ALL/g) ?? []).length >= 5);
assert.ok((compose.match(/no-new-privileges=true/g) ?? []).length >= 6);
assert.ok((compose.match(/read_only: true/g) ?? []).length >= 5);
assert.match(compose, /web:[\s\S]*user: "101:101"[\s\S]*"8080:8080"/);
assert.match(compose, /http:\/\/127\.0\.0\.1:8080\/backend-api\/api\/ready/);
assert.match(compose, /image: "\$\{DIVA_POSTGRES_IMAGE:-diva-player-postgres:16\.16-pgvector-0\.8\.6-hardened-r1\}"/);
assert.match(compose, /postgres:[\s\S]*pull_policy: never/);
// The data volumes have no default: the old names are the SBC rollback copies.
assert.match(compose, /postgres_data:\s*\n\s+name: "\$\{DIVA_POSTGRES_VOLUME:\?DIVA_POSTGRES_VOLUME is required\}"/);
assert.doesNotMatch(compose, /DIVA_(POSTGRES|QDRANT)_VOLUME:-/);
assert.doesNotMatch(compose, /pgvector\/pgvector|ccc6e83d/);
assert.match(compose, /postgres:[\s\S]*cap_drop:\s*- ALL[\s\S]*cap_add:[\s\S]*- CHOWN[\s\S]*- DAC_OVERRIDE[\s\S]*- FOWNER[\s\S]*- SETGID[\s\S]*- SETUID/);
assert.doesNotMatch(compose, /schema\.sql:\/docker-entrypoint-initdb\.d/);
assert.match(compose, /qdrant:[\s\S]*image: diva-player-qdrant:v1\.19\.0-hardened-r1[\s\S]*user: "1000:1000"[\s\S]*QDRANT__STORAGE__SNAPSHOTS_PATH: \/qdrant\/storage\/snapshots[\s\S]*QDRANT__TELEMETRY_DISABLED: "true"[\s\S]*read_only: true[\s\S]*pids_limit: 512/);
assert.match(compose, /qdrant_data:\s*\n\s+name: "\$\{DIVA_QDRANT_VOLUME:\?DIVA_QDRANT_VOLUME is required\}"/);
assert.match(compose, /migrate:[\s\S]*image: "\$\{DIVA_POSTGRES_MIGRATE_IMAGE:-diva-player-postgres-migrate:16\.16-hardened-r1\}"[\s\S]*pull_policy: never[\s\S]*user: "65534:65534"[\s\S]*\.\/database\/migrate\.sh:\/migrations\/migrate\.sh:ro[\s\S]*\.\/database\/migrations:\/migrations\/sql:ro[\s\S]*entrypoint: \["sh", "\/migrations\/migrate\.sh"\][\s\S]*read_only: true[\s\S]*pids_limit: 128/);
// Migrations such as 0019 must run as the tags owner.
assert.match(compose, /migrate:[\s\S]*PGUSER: "\$\{DIVA_DB_ADMIN_USER:-vocadb\}"/);
assert.doesNotMatch(compose, /postgres:16-alpine@sha256|cf78e766/);
assert.match(postgresDockerfile, /postgres:16-alpine3\.23@sha256:9afe26709faad4c173fea5380b215bd6eb9691b05aa1be5b86cec8e0285da914/);
assert.match(postgresDockerfile, /PGVECTOR_COMMIT=8ee86c96f0fd72390f890aa8a336fda6d3ab4c6c/);
assert.match(postgresDockerfile, /PGVECTOR_ARCHIVE_SHA256=d076a3098010905fd60256649327809651f6288327db6413f0938305f62ea299/);
assert.match(postgresDockerfile, /DIVA_POSTGRES_SOURCE_BUNDLE_SHA256/);
assert.match(postgresDockerfile, /COPY --chown=0:0 schema\.sql \/docker-entrypoint-initdb\.d\/01_schema\.sql/);
assert.match(postgresDockerfile, /sed -i 's\/\^postgres:x:70:70:\/postgres:x:999:999:\/' \/etc\/passwd/);
assert.match(postgresDockerfile, /runtime-contract="alpine-root-init-su-exec-uid999-v1"/);
assert.doesNotMatch(postgresDockerfile, /apk upgrade/);
assert.match(postgresMigrateDockerfile, /alpine:3\.23\.3@sha256:25109184c71bdad752c8312a8623239686a9a2071e8825f20acb8f2198c3f659/);
assert.equal(alpineLock.images.migrate.packages['postgresql16-client'].version, '16.16-r0');
assert.match(postgresMigrateDockerfile, /test "\$\(psql --version\)" = 'psql \(PostgreSQL\) 16\.16';/u);
assert.match(postgresMigrateDockerfile, /USER 65534:65534/);
assert.match(postgresMigrateDockerfile, /ENTRYPOINT \["psql"\]/);
// The only file migrate takes from its build context is its vendored APKs, which the same
// step deletes again.
assert.deepEqual(
  postgresMigrateDockerfile.match(/^(?:COPY|ADD)\b.*$/gmu),
  ['COPY vendor/alpine/v3.23/migrate/ /tmp/diva-apk/'],
);
assert.doesNotMatch(postgresMigrateDockerfile, /apk upgrade/);
assert.match(postgresMigrateDockerfile, /test ! -e \/usr\/local\/bin\/gosu/);
assert.deepEqual(databaseDockerignore.trim().split('\n'), [
  '*',
  '!Dockerfile.pgvector',
  '!Dockerfile.migrate',
  '!schema.sql',
  '# vendor/ holds only the APKs that alpine-packages.lock.json pins and the pgvector archive',
  '# whose SHA-256 Dockerfile.pgvector checks; the tests fail on any other file there.',
  '!vendor/',
]);
assert.match(webDockerignore, /(?:^|\n)\*\*\/__pycache__\/(?:\n|$)/);
assert.match(webDockerfile, /node:22\.22\.2-alpine@sha256:8ea2348b068a9544dae7317b4f3aafcdc032df1647bb7d768a05a5cad1a7683f/);
assert.match(webDockerfile, /nginxinc\/nginx-unprivileged:alpine@sha256:901e944d1f4fc2bd077e8f5568b98c1f6f8cdacf6b97a87747c43134a339b9a7/);
assert.match(apiDockerfile, /aspnet:10\.0-alpine-extra@sha256:84b15b63c7852525262cc51a5bdd03739fb255c55e42107d8cc314740a83b36a/);
assert.match(apiDockerfile, /sdk:10\.0-alpine@sha256:0294f285d062afacc8b5f6d7febb0cd4ee879320e5585fa15f2f4ebf1feb9ba7/);
assert.match(gatewayDockerfile, /haproxy:3\.0-alpine@sha256:34cc7d1f6142464d7d2b73e2a1eef7392556dbf304160aef543e513cfd9e5162/);
assert.match(
  gatewayDockerfile,
  /USER haproxy\s+RUN GATEWAY_PROXY_KEY=build-time-config-validation-only \\\s+haproxy -c -f \/usr\/local\/etc\/haproxy\/haproxy\.cfg/u,
);
// Alpine packages on top of the Web, API and gateway bases come only from the block that
// scripts/alpine-packages.py renders from alpine-packages.lock.json. Versions, SHA-256 and
// the CVE floors are checked by scripts/test-alpine-packages.py.
for (const dockerfile of [webDockerfile, apiDockerfile, gatewayDockerfile]) {
  assert.equal(dockerfile.split('# BEGIN alpine-packages: generated by scripts/alpine-packages.py').length, 2);
  assert.match(dockerfile, /echo "\$sha256  \$apk_file" \| sha256sum -c -; \\\n[^\n]*done < \/tmp\/diva-apk\/selected; \\\n\s+apk add --no-network \/tmp\/diva-apk\/install\/\*\.apk;/u);
  assert.doesNotMatch(dockerfile, /apk (?:upgrade|update)|apk add --no-cache|--allow-untrusted|--force-broken-world|--repository|\/edge\//u);
}
// The vendored APKs are mounted for the install step only, so no layer keeps them.
assert.match(webDockerfile, /RUN --mount=type=bind,source=vendor\/alpine\/v3\.24,target=\/tmp\/diva-apk-vendor \\\n/u);
assert.match(apiDockerfile, /RUN --mount=type=bind,source=vendor\/alpine\/v3\.24,target=\/tmp\/diva-apk-vendor \\\n/u);
assert.match(gatewayDockerfile, /RUN --mount=type=bind,source=vendor,target=\/tmp\/diva-apk-vendor \\\n/u);
for (const dockerfile of [webDockerfile, apiDockerfile, gatewayDockerfile]) {
  assert.doesNotMatch(dockerfile, /COPY [^\n]*vendor/u);
}
// The rolling builds Web, API and gateway with BuildKit through the buildx plugin and
// checks for the plugin before it builds. The stateful stage tools build PostgreSQL,
// migrate and Qdrant with the classic builder (DOCKER_BUILDKIT=0): it also builds the
// audit stages before the runtime target, which BuildKit would skip. Keep those three
// to what the classic builder reads.
for (const [name, dockerfile] of Object.entries({
  'backend/database/Dockerfile.pgvector': postgresDockerfile,
  'backend/database/Dockerfile.migrate': postgresMigrateDockerfile,
  'backend/qdrant/Dockerfile': qdrantDockerfile,
})) {
  assert.doesNotMatch(dockerfile, /^#\s*(?:syntax|check)\s*=/imu, `${name} sets a BuildKit frontend directive`);
  assert.doesNotMatch(dockerfile, /^\s*RUN\s+(?:\\\s+)?--/imu, `${name} uses a RUN flag that only BuildKit reads`);
  assert.doesNotMatch(
    dockerfile,
    /^\s*(?:COPY|ADD)\s+(?:--(?:from|chown)=\S+\s+)*--(?!from=|chown=)/imu,
    `${name} uses a COPY or ADD flag that only BuildKit reads`,
  );
  assert.doesNotMatch(dockerfile, /^\s*(?:RUN|COPY|ADD)\b[^\n]*<<-?\s*['"]?\w/imu, `${name} uses a heredoc`);
}
// The stateful images take their Alpine packages only from the block that
// scripts/alpine-packages.py renders for the classic builder: the APKs are copied into
// the build, checked against the SHA-256 in the lock, installed without network and
// deleted in the same step. The pgvector builder stage keeps its pinned build tools.
for (const [image, dockerfile, copy, install, installed] of [
  [
    'postgres', postgresDockerfile, 'COPY vendor/alpine/v3.23/postgres/ /tmp/diva-apk/',
    '    apk add --no-network /tmp/diva-apk/install/*.apk; \\\n', '/lib/apk/db/installed',
  ],
  [
    'migrate', postgresMigrateDockerfile, 'COPY vendor/alpine/v3.23/migrate/ /tmp/diva-apk/',
    '    apk add --no-network /tmp/diva-apk/install/*.apk; \\\n', '/lib/apk/db/installed',
  ],
  [
    'qdrant-audit', qdrantDockerfile, 'COPY vendor/ /tmp/diva-apk/',
    '    apk --root /opt/diva-audit-root --keys-dir /etc/apk/keys --initdb --no-network --no-cache --no-scripts add \\\n'
      + '      /tmp/diva-apk/install/*.apk; \\\n',
    '/opt/diva-audit-root/lib/apk/db/installed',
  ],
]) {
  const lock = alpineLock.images[image];
  assert.equal(lock.render, 'copy', `${image} must be rendered for the classic builder`);
  assert.equal(lock.alpine, '3.23');
  assert.equal(dockerfile.split('# BEGIN alpine-packages: generated by scripts/alpine-packages.py').length, 2);
  const block = dockerfile.slice(
    dockerfile.indexOf('# BEGIN alpine-packages:'),
    dockerfile.indexOf('# END alpine-packages') + '# END alpine-packages'.length,
  );
  const outside = dockerfile.replace(block, '');
  assert.ok(block.includes(`\n${copy}\nRUN set -eux; \\\n`), `${image} must copy its vendored APKs`);
  assert.ok(block.includes(install), `${image} must install only the checked files`);
  assert.ok(block.indexOf('sha256sum -c -') < block.indexOf(install));
  assert.ok(block.includes(`${installed})" = "$version"; \\\n`));
  assert.ok(block.endsWith('    rm -r /tmp/diva-apk\n# END alpine-packages'));
  assert.doesNotMatch(block, /wget|https:|--allow-untrusted|--repositor|--mount/u);
  assert.doesNotMatch(dockerfile, /\bwget\b|dl-cdn\.alpinelinux\.org|--allow-untrusted|--force-broken-world|\/edge\//u);
  assert.doesNotMatch(dockerfile, /COPY [^\n]*vendor\/alpine\/v3\.24/u);
  const runtimeOutside = image === 'postgres' ? outside.slice(outside.lastIndexOf('\nFROM ')) : outside;
  assert.doesNotMatch(runtimeOutside, /\bapk\s+(?:-\S+\s+)*(?:add|update|upgrade|fix)\b/u, `${image} installs packages outside the block`);
}
assert.match(postgresDockerfile, /AS pgvector-builder\n[\s\S]*?RUN apk add --no-cache \\\n      build-base=0\.5-r3 \\\n      postgresql16-dev=16\.16-r0\n/u);
assert.deepEqual(alpineLock.images.postgres.unbundled.packages, { 'build-base': '0.5-r3', 'postgresql16-dev': '16.16-r0' });
assert.match(postgresDockerfile, /COPY vendor\/pgvector\/pgvector-8ee86c96f0fd72390f890aa8a336fda6d3ab4c6c\.tar\.gz \/tmp\/pgvector\.tar\.gz\n/u);
assert.equal(
  createHash('sha256').update(await readFile(new URL(
    '../backend/database/vendor/pgvector/pgvector-8ee86c96f0fd72390f890aa8a336fda6d3ab4c6c.tar.gz',
    import.meta.url,
  ))).digest('hex'),
  'd076a3098010905fd60256649327809651f6288327db6413f0938305f62ea299',
);
// CVE-2026-107891: the musl fix keeps the SHA-256 the Dockerfiles pinned before the APKs
// moved into the repository; the build checks each APK against apk-packages.list.
for (const image of ['postgres', 'migrate', 'qdrant-audit']) {
  const list = await vendorList(alpineLock.images[image].vendor);
  for (const [name, aarch64, x86_64] of [
    ['musl', 'd7043c549029c98d438e9bc94213b006e5c88540eb58d1f5b0f0d1d56dbf9c98', 'd49d703392f1a6d2fe822db1b57e61735063077e1ad846d5f40d79fe507ec727'],
    ['musl-utils', 'df4a9a4bb81a76af36779d2c5ef28ac5a1778670788bb4cd152def522904df8f', 'ee9a8106067ead36b8930f5ccdb3e515574871ac8e07f88cc7bab7049effc945'],
  ]) {
    if (image === 'qdrant-audit' && name === 'musl-utils') {
      assert.equal(alpineLock.images[image].packages[name], undefined);
      continue;
    }
    assert.equal(alpineLock.images[image].packages[name].version, '1.2.5-r24');
    assert.deepEqual(alpineLock.images[image].packages[name].sha256, { aarch64, x86_64 });
    assert.ok(list.includes(`aarch64 ${name} 1.2.5-r24 ${aarch64}`), `${image} ${name} aarch64`);
    assert.ok(list.includes(`x86_64 ${name} 1.2.5-r24 ${x86_64}`), `${image} ${name} x86_64`);
  }
}
assert.match(apiDockerfile, /Microsoft\.AspNetCore\.App 10\.0\.16 /u);
assert.match(apiDockerfile, /Microsoft\.NETCore\.App 10\.0\.16 /u);
assert.match(apiDockerfile, /test "\$\(dotnet --version\)" = "10\.0\.404"/u);
assert.match(apiDockerfile, /COPY \["VocadbRecommender\/VocadbRecommender\.csproj", "VocadbRecommender\/packages\.lock\.json"/u);
assert.match(apiDockerfile, /dotnet restore [^\n]* --locked-mode/u);
assert.doesNotMatch(gatewayDockerfile, /\bcurl\b/u);
assert.match(compose, /wget -q -T 5 -O \/dev\/null http:\/\/127\.0\.0\.1:5000\/api\/ready/u);
assert.equal(
  (compose.match(/^\s*stop_grace_period:\s*30s\s*$/gmu) ?? []).length,
  3,
  'API, gateway, and Web must share the exact 30-second stop contract',
);
assert.deepEqual(JSON.parse(sdkContract), {
  sdk: { version: '10.0.404', rollForward: 'disable', allowPrerelease: false },
});
assert.equal(JSON.parse(apiPackagesLock).version, 1);
assert.equal(JSON.parse(apiTestPackagesLock).version, 1);
assert.match(apiProject, /<TargetFramework>net10\.0<\/TargetFramework>/u);
assert.match(apiTestsProject, /<TargetFramework>net10\.0<\/TargetFramework>/u);
assert.deepEqual(Object.keys(JSON.parse(apiPackagesLock).dependencies), ['net10.0']);
assert.deepEqual(Object.keys(JSON.parse(apiTestPackagesLock).dependencies), ['net10.0']);
assert.doesNotMatch(apiProject, /PackageReference Include="Microsoft.Extensions.Caching.Memory"/u);
assert.match(apiProject, /<RestorePackagesWithLockFile>true<\/RestorePackagesWithLockFile>/u);
// Locked restore is enforced on the command line (CI, the API image, pre-push).
// RestoreLockedMode in the project blocks Dependabot from rewriting the lock files.
assert.doesNotMatch(apiProject, /<RestoreLockedMode>/u);
assert.match(apiTestsProject, /<RestorePackagesWithLockFile>true<\/RestorePackagesWithLockFile>/u);
assert.doesNotMatch(apiTestsProject, /<RestoreLockedMode>/u);
assert.doesNotMatch(compose, /\n  api:\s*\n/);
assert.match(compose, /image: "\$\{DIVA_API_IMAGE:-diva-player-api:local\}"/);
assert.match(compose, /image: "\$\{DIVA_GATEWAY_IMAGE:-diva-player-api-gateway:local\}"/);
assert.match(compose, /image: "\$\{DIVA_WEB_IMAGE:-diva-player-web:local\}"/);
assert.match(compose, /Maximum Pool Size=16/);
assert.match(compose, /Recommender__Bulkhead__AggregatePermitLimit: "\$\{DIVA_API_AGGREGATE_CONCURRENCY:-6\}"/);
assert.match(compose, /Recommender__Bulkhead__DatabaseConnectionReserve: "\$\{DIVA_API_DB_CONNECTION_RESERVE:-4\}"/);
assert.match(compose, /Recommender__Bulkhead__HeavyPermitLimit: "\$\{DIVA_API_HEAVY_CONCURRENCY:-6\}"/);
assert.match(compose, /mem_limit: "768m"/);
assert.match(compose, /pids_limit: 256/);
assert.match(compose, /DIVA_API_DB_USER:\?DIVA_API_DB_USER is required/);
assert.match(compose, /DIVA_API_DB_PASSWORD:\?DIVA_API_DB_PASSWORD is required/);
assert.match(compose, /DIVA_DB_ADMIN_PASSWORD:\?DIVA_DB_ADMIN_PASSWORD is required/);
assert.match(compose, /PAGES_PROXY_KEY:\?PAGES_PROXY_KEY is required/);
assert.doesNotMatch(compose, /vocadb_secret/);
assert.doesNotMatch(apiSettings, /vocadb_secret|Password=/);
assert.doesNotMatch(backendEnvExample, /vocadb_secret/);
assert.match(
  discoveryEligibleLookupMigration,
  /CREATE INDEX CONCURRENTLY IF NOT EXISTS song_discovery_eligible_song_idx\s+ON song_discovery_quality \(song_id\)\s+WHERE discovery_eligible;/,
);
assert.doesNotMatch(discoveryEligibleLookupMigration, /\b(?:DROP|DELETE|UPDATE|GRANT|REVOKE)\b/i);
assert.match(discoveryEligibleLookupMigration, /index_state\.indisvalid/);
assert.match(discoveryEligibleLookupMigration, /index_state\.indisready/);
assert.match(discoveryEligibleLookupMigration, /pg_get_expr\(index_state\.indpred, index_state\.indrelid, FALSE\) = 'discovery_eligible'/);
assert.match(discoveryEligibleLookupMigration, /invalid or unexpected semantics/);
assert.match(workflow, /backend\/database\/migrations\/0021_discovery_eligible_song_lookup\.sql/);
assert.match(workflow, /DROP INDEX song_discovery_eligible_song_idx/);
assert.match(workflow, /indisvalid AND indisready/);
assert.match(apiSettings, /"CollectionHybrid": "song_hybrid_active"/);
assert.match(apiSettings, /"CollectionMetadata": "song_metadata_active"/);
assert.match(apiSettings, /"CollectionAudio": "song_audio"/);
assert.match(apiSettings, /"CollectionNamed": "songs_v2_active"/);
assert.match(qdrantService, /GetCollectionInfoAsync\(collectionName, cancellationToken\)/);
assert.match(qdrantService, /ListAliasesAsync\(cancellationToken\)/);
assert.match(qdrantService, /db\.ReadRecommendationPublicationGenerationUncachedAsync/);
assert.match(qdrantService, /_opts\.CollectionNamed[\s\S]*_opts\.CollectionHybrid[\s\S]*_opts\.CollectionMetadata[\s\S]*_opts\.CollectionAudio/);
assert.match(apiProject, /PackageReference Include="Qdrant\.Client" Version="1\.19\.0"/);
assert.match(qdrantService, /GetDenseVector\(\)/);
assert.match(
  qdrantService,
  /var points = await _client\.QueryAsync\([\s\S]*?return \(points, "query"\);/,
);
assert.match(
  qdrantService,
  /catch \(RpcException exception\) when \(IsLegacyQueryApiUnavailable\(exception\)\)[\s\S]*?var points = await _client\.SearchAsync\([\s\S]*?return \(points, "legacy-search-fallback"\);/,
);
assert.match(qdrantService, /exception\.StatusCode == StatusCode\.Unimplemented/);
const audioOnlySearch = qdrantService.match(
  /public async Task<List<\(int SongId, double Score\)>> SearchAudioOnlyAsync[\s\S]*?public async Task<List<\(int SongId, double Score\)>> SearchMetadataSimilarAsync/,
)?.[0];
assert.ok(audioOnlySearch, 'audio-only Qdrant search contract was not found');
assert.match(audioOnlySearch, /collectionName: _opts\.CollectionAudio/);
assert.doesNotMatch(audioOnlySearch, /collectionName: _opts\.CollectionNamed/);
assert.doesNotMatch(audioOnlySearch, /vectorName: "audio"/);
assert.match(qdrantService, /CollectionUnavailable:/);
assert.match(dbService, /recommendation_publication_generation/);
assert.match(dbService, /ReadRecommendationPublicationGenerationUncachedAsync/);
assert.match(dbService, /RecommendationPublicationGenerationCacheDuration[\s\S]*TimeSpan\.FromSeconds\(5\)/);
const audioHealthSelector = memberOf(dbService, 'public async Task<AudioFeatureHealth> CheckAudioFeatureHealthAsync(');
assert.ok(audioHealthSelector, 'audio feature health selector contract was not found');
assert.match(audioHealthSelector, /AND " \+ AudioHealthActionablePvPredicateSql \+ @"/);
assert.match(dbService, /_publicationGenerationLock\.WaitAsync\(cancellationToken\)/);
assert.match(dbService, /ObserveRecommendationPublicationGenerationAsync/);
assert.match(dbService, /RecommendationCacheKey\(publicationGeneration, \$"song:\{id\}"\)/);
assert.match(program, /UseMiddleware<RecommendationPublicationMiddleware>/);
assert.match(compose, /max-size: "10m"/);
assert.match(compose, /max-file: "5"/);
assert.match(gateway, /server api_a api_a:5000 maxconn 128 check/);
assert.match(gateway, /server api_b api_b:5000 maxconn 128 check/);
assert.match(gateway, /stats socket \/tmp\/haproxy-admin\.sock/);
assert.match(gateway, /maxconn 512/);
assert.match(gateway, /timeout queue 3s/);
assert.match(gateway, /frontend api_front[\s\S]*maxconn 256/);
assert.match(gateway, /balance hdr\(X-Diva-Balance-Key\)/);
assert.match(gateway, /X-Diva-Api-Slot/);
assert.match(nginx, /proxy_pass http:\/\/api_gateway:5000\//);
assert.match(nginx, /listen 8080/);
assert.match(
  nginx,
  /map \$http_x_diva_client_key \$diva_visitor_ip \{\s*default \$http_x_diva_client_key;\s*"" \$http_cf_connecting_ip;\s*\}/,
  'The API must see each public visitor, not the one address Cloudflare Pages sends for everyone.',
);
assert.match(nginx, /location \/backend-api\/ \{[^}]*proxy_set_header CF-Connecting-IP \$diva_visitor_ip;/);
assert.match(nginx, /location \^~ \/diva-player\/assets\//);
assert.match(nginx, /Cache-Control "public, max-age=31536000, immutable"/);
assert.match(nginx, /location = \/diva-player\/index\.html[\s\S]*Cache-Control "no-cache"/);
assert.match(staticHeaders, /\/assets\/\*[\s\S]*Cache-Control: public, max-age=31536000, immutable/);
assert.match(staticHeaders, /\/index\.html[\s\S]*Cache-Control: no-cache/);
assert.match(deploy, /docker-create-\$service-returned-invalid-container-id/);
assert.match(deploy, /post-wait-state-drift/u);
assert.match(deploy, /Candidate \$service API image changed during validation/);
assert.match(deploy, /Candidate \$service API config changed during validation/);
assert.match(deploy, /New gateway image\/config changed after readiness/);
const sourceSnapshotStart = deploy.indexOf('create_private_source_snapshot() {');
const sourceSnapshotEnd = deploy.indexOf(
  '\nverify_private_source_snapshot() {',
  sourceSnapshotStart,
);
assert.ok(sourceSnapshotStart > 0 && sourceSnapshotEnd > sourceSnapshotStart);
const sourceSnapshotFunction = deploy.slice(sourceSnapshotStart, sourceSnapshotEnd);
assert.match(
  sourceSnapshotFunction,
  /SOURCE_TREE_ID=\$\(trusted_git rev-parse "\$GIT_COMMIT\^\{tree\}"\)/u,
);
assert.match(
  sourceSnapshotFunction,
  /trusted_git ls-tree -rz --full-tree "\$GIT_COMMIT"/u,
);
assert.match(
  sourceSnapshotFunction,
  /trusted_git -c tar\.umask=0022 archive --format=tar "\$GIT_COMMIT"[\s\\]*> "\$SOURCE_ARCHIVE_FILE"/u,
);
assert.match(
  sourceSnapshotFunction,
  /current_head=\$\(trusted_git rev-parse --verify 'HEAD\^\{commit\}'\)[\s\S]*current_remote_main=\$\(trusted_git rev-parse --verify[\s\S]*'refs\/remotes\/origin\/main\^\{commit\}'\)[\s\S]*current_tree=\$\(trusted_git rev-parse "\$GIT_COMMIT\^\{tree\}"\)[\s\S]*\[ "\$current_head" = "\$GIT_COMMIT" \][\s\S]*\[ "\$current_remote_main" = "\$GIT_COMMIT" \][\s\S]*\[ "\$current_tree" = "\$SOURCE_TREE_ID" \]/u,
);
assert.match(
  sourceSnapshotFunction,
  /current_status=\$\(trusted_git status --porcelain=v1 --untracked-files=all\)[\s\S]*\|\| return 1[\s\S]*\[ -z "\$current_status" \]/u,
);
assert.match(
  sourceSnapshotFunction,
  /trusted_git diff-index --cached --quiet "\$GIT_COMMIT" --/u,
);
assert.doesNotMatch(
  sourceSnapshotFunction,
  /trusted_git ls-tree -rz --full-tree HEAD/u,
);
assert.doesNotMatch(
  sourceSnapshotFunction,
  /trusted_git archive --format=tar HEAD/u,
);
assert.match(
  sourceSnapshotFunction,
  /object_header = b"blob "[\s\S]*hashlib\.sha1 if len\(expected_object_id\) == 40 else hashlib\.sha256[\s\S]*set\(actual\) != set\(expected\)/u,
);
assert.match(
  sourceSnapshotFunction,
  /with tarfile\.open\(archive_file, mode="r:"\)[\s\S]*not member\.isreg\(\)[\s\S]*member\.mode not in \(0o644, 0o755\)[\s\S]*seen != set\(expected\)/u,
);
assert.match(
  sourceSnapshotFunction,
  /expected_directories = set\(\)[\s\S]*actual_directories = set\(\)[\s\S]*relative not in expected_directories[\s\S]*stat\.S_IMODE\(info\.st_mode\) != 0o755[\s\S]*info\.st_uid != expected_uid or info\.st_gid != expected_gid[\s\S]*actual_directories != expected_directories/u,
);
assert.match(
  sourceSnapshotFunction,
  /before\.st_uid != expected_uid or before\.st_gid != expected_gid[\s\S]*"\$SOURCE_TREE_ENTRIES_FILE" "\$SOURCE_SNAPSHOT_ROOT" 0 0/u,
);
assert.match(
  deploy,
  /trusted_git\(\)[\s\S]*\/usr\/bin\/setpriv[\s\S]*--reuid="\$SOURCE_REPOSITORY_UID" --regid="\$SOURCE_REPOSITORY_GID"[\s\S]*--clear-groups --no-new-privs[\s\S]*\/usr\/bin\/git/u,
);
assert.match(
  deploy,
  /origin=\$\(trusted_git config --no-includes --local --get-all remote\.origin\.url\)/u,
);
assert.match(deploy, /deterministic deployment test mode refuses uid 0/u);
assert.match(deploy, /ROOT_DIR=\$\(CDPATH= cd -- "\$\(\/usr\/bin\/dirname -- "\$0"\)\/\.\." && pwd\)/u);
assert.match(
  deploy,
  /STATE_ROOT=\/var\/lib\/diva-player-deploy[\s\S]*DEPLOY_LOCK_DIR="\$STATE_ROOT\/deploy\.lock"[\s\S]*STATEFUL_RUNTIME_CONTRACT="\$STATE_ROOT\/stateful-runtime-contract"/u,
);
assert.match(
  deploy,
  /prepare_deployment_state_root\(\)[\s\S]*validate_trusted_system_directory \/var\/lib[\s\S]*\[ "\$\(\/usr\/bin\/stat -c '%u:%g' "\$STATE_ROOT"\)" = 0:0 \][\s\S]*\[ "\$mode" = 700 \]/u,
);
assert.match(deploy, /HEALTH_ATTEMPTS=\$\{DIVA_DEPLOY_HEALTH_ATTEMPTS:-180\}/);
assert.match(deploy, /Refusing to enable unhealthy \$slot/);
assert.match(deploy, /stale-only-postgres-qdrant-ok/);
assert.match(deploy, /component\.get\("ok"\) is False/);
assert.match(deploy, /COMPOSE_VERSION=5\.3\.1/u);
assert.match(
  deploy,
  /COMPOSE_BINARY_SHA256=aa611e811d0ea25897839c404bfb5bf93ce706dc51c500a4457890f5d0606a86/u,
);
assert.match(
  deploy,
  /COMPOSE_BINARY=\/usr\/libexec\/docker\/cli-plugins\/docker-compose\n\s*BUILDX_BINARY=\/usr\/libexec\/docker\/cli-plugins\/docker-buildx[\s\S]*COMPOSE_COMMAND=\$COMPOSE_BINARY/u,
);
// The buildx plugin is pinned like Compose: the rolling builds Web, API and gateway with it.
assert.match(
  deploy,
  /BUILDX_VERSION_OUTPUT="github\.com\/docker\/buildx v0\.37\.1 0b265a9f62db554fa9aba6dd19e1bd5704bc7d8a"/u,
);
assert.match(
  deploy,
  /BUILDX_BINARY_SHA256=63b4d081c18d7ddb5d28b65fe91913541344aff6cb4254fe494ec7cc768c6e45/u,
);
const reviewedPluginBinary = deploy.match(
  /\n    verify_reviewed_plugin_binary\(\) \{\n[\s\S]*?\n    \}\n/u,
)?.[0];
assert.ok(reviewedPluginBinary, 'verify_reviewed_plugin_binary must exist');
assert.match(
  reviewedPluginBinary,
  /0:0:755:1[\s\S]*\[ "\$actual_sha" = "\$expected_sha" \][\s\S]*7f:45:4c:46[\s\S]*02:01:01[\s\S]*02:00:b7:00/u,
);
const reviewedCompose = deploy.match(
  /\n    verify_reviewed_compose\(\) \{\n[\s\S]*?\n    \}\n/u,
)?.[0];
assert.ok(reviewedCompose, 'verify_reviewed_compose must exist');
assert.match(
  reviewedCompose,
  /\/usr\/local\/lib\/docker\/cli-plugins[\s\S]*\/usr\/local\/libexec\/docker\/cli-plugins[\s\S]*\/usr\/lib\/docker\/cli-plugins[\s\S]*"\$COMPOSE_BINARY"\|"\$BUILDX_BINARY"\) ;;\n\s*\*\) return 1 ;;[\s\S]*\[ "\$entry_count" -eq 2 \] \|\| return 1[\s\S]*verify_reviewed_plugin_binary "\$COMPOSE_BINARY" "\$COMPOSE_BINARY_SHA256"[\s\S]*verify_reviewed_plugin_binary "\$BUILDX_BINARY" "\$BUILDX_BINARY_SHA256"[\s\S]*version --short[\s\S]*\[ "\$version_output" = "\$COMPOSE_VERSION" \] \|\| return 1[\s\S]*"\$BUILDX_BINARY" version\)[\s\S]*\[ "\$version_output" = "\$BUILDX_VERSION_OUTPUT" \]/u,
);
assert.match(
  deploy,
  /PRIVATE_DOCKER_CONFIG="\$DEPLOYMENT_DIR\/docker-cli-config"[\s\S]*printf '\{\}\\n' > "\$PRIVATE_DOCKER_CONFIG_FILE"[\s\S]*DOCKER_CONFIG="\$PRIVATE_DOCKER_CONFIG"[\s\S]*export DOCKER_CONFIG/u,
);
assert.match(
  deploy,
  /verify_private_docker_config\(\)[\s\S]*DOCKER_CONFIG_FILE_SHA256[\s\S]*config_entry_count[\s\S]*command_entry_count[\s\S]*verify_production_docker_platform\(\)[\s\S]*verify_private_docker_config \|\| return 1/u,
);
assert.match(
  deploy,
  /PRIVATE_COMMAND_DIR="\$DEPLOYMENT_DIR\/command-wrappers"[\s\S]*os\.O_EXCL[\s\S]*os\.O_NOFOLLOW[\s\S]*stat\.S_ISREG[\s\S]*metadata\.st_nlink != 1[\s\S]*metadata\.st_uid != 0 or metadata\.st_gid != 0/u,
);
assert.match(
  deploy,
  /os\.execve\("\/usr\/bin\/docker", \["\/usr\/bin\/docker", \*sys\.argv\[1:\]\], %s\)/u,
);
assert.match(
  deploy,
  /for name in \("DIVA_API_IMAGE", "DIVA_GATEWAY_IMAGE", "DIVA_WEB_IMAGE"\):[\s\S]*os\.execve\([\s\S]*"\/usr\/libexec\/docker\/cli-plugins\/docker-compose"/u,
);
assert.match(
  deploy,
  /compose, project, compose_file, backend_env_file = sys\.argv\[1:\][\s\S]*\[compose, "--env-file", backend_env_file,/u,
);
assert.match(deploy, /production tar environment override is forbidden: TAR_OPTIONS/u);
assert.ok(
  (deploy.match(/\/usr\/bin\/env -i[\s\\]*\n[\s\S]{0,160}?\/usr\/bin\/tar/gu) ?? [])
    .length >= 2,
);
assert.match(deploy, /DOCKER_DEFAULT_PLATFORM/u);
assert.match(qdrantDockerfile, /qdrant\/qdrant:v1\.19\.0-unprivileged@sha256:a0e04fe623cb064502cd869cefc1dc7ce359d8edd481063b5bd351c0a0a2c91e/);
assert.match(qdrantDockerfile, /FROM scratch AS audit-tools/);
// CVE-2026-140044: the calibrated audit runtime installs hash-pinned busybox r34 files,
// exactly busybox, busybox-binsh and musl, into the empty audit root without scripts.
const qdrantAuditList = await vendorList(alpineLock.images['qdrant-audit'].vendor);
assert.equal(alpineLock.images['qdrant-audit'].root, '/opt/diva-audit-root');
assert.deepEqual(
  Object.fromEntries(Object.entries(alpineLock.images['qdrant-audit'].packages).map(([name, entry]) => [name, entry.version])),
  { busybox: '1.37.0-r34', 'busybox-binsh': '1.37.0-r34', musl: '1.2.5-r24' },
);
for (const pin of [
  'x86_64 busybox 1.37.0-r34 fa7fad070289ba79cc3c776f0f4155213a9dc004832ffea9bb8a780ca37ed163',
  'x86_64 busybox-binsh 1.37.0-r34 c05e9ff1e83dcaafa69e8b2cddd20d14333efd261b21942cd25eae91b73c6ec4',
  'aarch64 busybox 1.37.0-r34 1bb067732f47015db667dea7150e42e2162d8310151331e45d2f869ed56b8752',
  'aarch64 busybox-binsh 1.37.0-r34 ecc2e1a7b5f84718d6dd61f15d67f10cf01ab744d97372500dc74931e88f07b8',
]) {
  assert.ok(qdrantAuditList.includes(pin), `Qdrant audit stage must keep ${pin}`);
}
assert.equal(qdrantAuditList.filter(line => !line.startsWith('#') && line !== '').length, 6);
// The vendored install must finish before the calibrated audit checks run.
assert.ok(qdrantDockerfile.indexOf('# END alpine-packages') < qdrantDockerfile.indexOf('audit=/opt/diva-audit-root;'));
assert.ok(qdrantDockerfile.indexOf('AS audit-source') < qdrantDockerfile.indexOf('# BEGIN alpine-packages:'));
assert.ok(qdrantDockerfile.indexOf('# END alpine-packages') < qdrantDockerfile.indexOf(' AS source'));
assert.match(qdrantDockerfile, /FROM scratch AS runtime/);
assert.match(qdrantDockerfile, /runtime-packages\.tsv/);
assert.match(qdrantDockerfile, /qdrant-binary\.sha256/);
assert.match(qdrantDockerfile, /qdrant-config-tree\.sha256/);
assert.match(qdrantDockerfile, /rootless-readonly-scratch-v3/);
assert.match(qdrantDockerfile, /QDRANT__STORAGE__SNAPSHOTS_PATH="\/qdrant\/storage\/snapshots"/);
assert.match(qdrantDockerfile, /QDRANT__TELEMETRY_DISABLED="true"/);
assert.match(qdrantDockerfile, /ENTRYPOINT \["\/qdrant\/qdrant"\]/);
assert.match(qdrantDockerfile, /CMD \["--config-path", "\/qdrant\/config\/production\.yaml"\]/);
assert.match(qdrantDockerfile, /apt-get install --yes --no-install-recommends --only-upgrade[\s\S]*libssl3t64=3\.5\.9-1~deb13u1[\s\S]*openssl-provider-legacy=3\.5\.9-1~deb13u1/u);
assert.match(qdrantDockerfile, /--only-upgrade \\\r?\n\s+libc6=2\.41-12\+deb13u6 \\\r?\n\s+libc-bin=2\.41-12\+deb13u6 \\\r?\n/u);
assert.match(qdrantDockerfile, /\[ "\$\(dpkg-query -W -f='\$\{Version\}' libc6\)" = 2\.41-12\+deb13u6 \]/u);
assert.match(qdrantDockerfile, /\[ "\$\(dpkg-query -W -f='\$\{Version\}' libc-bin\)" = 2\.41-12\+deb13u6 \]/u);
assert.doesNotMatch(qdrantDockerfile, /apt-get (?:dist-upgrade|upgrade)|dpkg-inventory\.tsv/u);
// apt reads Debian's snapshot at one fixed time, so a later Debian release cannot remove the
// pinned versions; the base image's own sources keep their Signed-By keyring.
assert.match(qdrantDockerfile, /snapshot=20261213T000000Z; \\\r?\n/u);
assert.match(qdrantDockerfile, /s#\^URIs: http:\/\/deb\.debian\.org\/debian\\\$#URIs: http:\/\/snapshot\.debian\.org\/archive\/debian\/\$snapshot#/u);
assert.match(qdrantDockerfile, /s#\^URIs: http:\/\/deb\.debian\.org\/debian-security\\\$#URIs: http:\/\/snapshot\.debian\.org\/archive\/debian-security\/\$snapshot#/u);
assert.match(qdrantDockerfile, /if grep -rqs '\^\[\^#\]\*deb\\\.debian\\\.org' \/etc\/apt\/sources\.list \/etc\/apt\/sources\.list\.d; then exit 1; fi;/u);
assert.match(qdrantDockerfile, /apt-get -o Acquire::Check-Valid-Until=false -o Acquire::Retries=3 update;/u);
assert.doesNotMatch(qdrantDockerfile, /Signed-By|trusted=yes|AllowInsecureRepositories|allow-unauthenticated/u);
assert.match(qdrantDockerfile, /USER 1000:1000/);

// The audit contract helper must render the digest backend/qdrant/Dockerfile
// expects on each architecture, and the Dockerfile's /lib64, usrmerge and dpkg
// owner checks must keep their exact contracts.
const bashCommand = process.platform === 'win32'
  ? 'C:\\Program Files\\Git\\bin\\bash.exe'
  : 'bash';
const shellPath = path => {
  const normalized = path.replaceAll('\\', '/');
  return process.platform === 'win32'
    ? normalized.replace(/^([A-Za-z]):/u, (_, drive) => `/${drive.toLowerCase()}`)
    : normalized;
};
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const qdrantAuditContractHelper = fileURLToPath(
  new URL('../backend/qdrant/audit-contract.sh', import.meta.url),
);
for (const [architecture, busyboxSha256, contractSha256] of [
  [
    'x86_64',
    '887a9eb04bea7ae726cbd2dd27bdac610e1034b307b8d2921384d76cc4d84e88',
    '2d2f497dc1ae6656b7764ad21618e19c363bd5eb5ae366192fd5088ccbf82cb7',
  ],
  [
    'aarch64',
    '030b4a86a4cd5fb6769c816be4fb7ca87cc154bff55d1140e4b1e8029159f463',
    '3ef5d94a0028ebfa223916fd0da44485df6059ab12ae4d9ff2f64b10cfc846e1',
  ],
]) {
  const rendered = spawnSync(bashCommand, [
    shellPath(qdrantAuditContractHelper), architecture, busyboxSha256,
  ], { encoding: null, windowsHide: true });
  assert.equal(rendered.status, 0, `audit contract helper failed for ${architecture}`);
  assert.equal(sha256(rendered.stdout), contractSha256);
}
assert.match(qdrantDockerfile, /ln -snf \/bin\/busybox "\$audit\/bin\/sh"/);
assert.match(
  qdrantDockerfile,
  /\[ "\$\(readlink "\$audit\/bin\/sh"\)" = \/bin\/busybox \]/,
);
assert.match(qdrantDockerfile, /install_usrmerge_link \/lib usr\/lib/);
const optionalLib64ReservationContract = qdrantDockerfile.slice(
  qdrantDockerfile.indexOf('verify_absent_lib64_reservation() {'),
  qdrantDockerfile.indexOf('    write_package_inventory() {'),
);
assert.match(
  optionalLib64ReservationContract,
  /\[ ! -e \/lib64 \] && \[ ! -L \/lib64 \]/,
  'an absent /lib64 must not be a broken symlink',
);
assert.match(
  optionalLib64ReservationContract,
  /\[ ! -e \/usr\/lib64 \] && \[ ! -L \/usr\/lib64 \]/,
  'an absent /lib64 layout must not retain its /usr target',
);
assert.match(
  optionalLib64ReservationContract,
  /\[ ! -e \/\.lib64\.usr-is-merged \] && \[ ! -L \/\.lib64\.usr-is-merged \]/,
  'an absent /lib64 layout must not retain the diverted hidden sibling',
);
assert.match(
  optionalLib64ReservationContract,
  /diversion by base-files from: \/lib64[\s\S]*diversion by base-files to: \/\.lib64\.usr-is-merged/u,
  'an absent /lib64 must retain the exact base-files reservation pair',
);
assert.match(
  optionalLib64ReservationContract,
  /dpkg-divert --listpackage \/lib64\)" = base-files[\s\S]*dpkg-divert --truename \/lib64\)" = \/\.lib64\.usr-is-merged/u,
  'the absent reservation must agree with dpkg-divert owner and truename',
);
assert.doesNotMatch(
  optionalLib64ReservationContract,
  /record_(?:named_)?package/,
  'a reservation without copied content must not enter the runtime package inventory',
);

const optionalLib64MaterializationContract = qdrantDockerfile.slice(
  qdrantDockerfile.indexOf('install_usrmerge_link /lib usr/lib'),
  qdrantDockerfile.indexOf('    interpreter=$(ldd /qdrant/qdrant'),
);
assert.match(
  optionalLib64MaterializationContract,
  /if \[ -e \/lib64 \] \|\| \[ -L \/lib64 \]; then[\s\S]*install_usrmerge_link \/lib64 usr\/lib64[\s\S]*lib64_runtime_link=usr\/lib64;[\s\S]*else[\s\S]*verify_absent_lib64_reservation[\s\S]*lib64_runtime_link=absent;/u,
  '/lib64 materialization must distinguish an exact link from an exact reservation-only layout',
);
assert.match(
  qdrantDockerfile,
  /printf '%s\\n' '\/lib=usr\/lib' "\/lib64=\$lib64_runtime_link"/,
  'runtime link evidence must encode the selected /lib64 layout',
);
const finalLib64LayoutContract = qdrantDockerfile.slice(
  qdrantDockerfile.indexOf('case "$lib64_runtime_link" in'),
  qdrantDockerfile.indexOf('    test -s "$root/var/lib/dpkg/status"'),
);
assert.match(
  finalLib64LayoutContract,
  /usr\/lib64\)[\s\S]*test -L "\$root\/lib64"[\s\S]*test -d "\$root\/usr\/lib64" && test ! -L "\$root\/usr\/lib64"/u,
  'the linked scratch layout must retain one symlink and one real target directory',
);
assert.match(
  finalLib64LayoutContract,
  /absent\)[\s\S]*test ! -e "\$root\/lib64" && test ! -L "\$root\/lib64";[\s\S]*test ! -e "\$root\/usr\/lib64" && test ! -L "\$root\/usr\/lib64"/u,
  'the reservation-only scratch layout must retain neither link nor target',
);
assert.doesNotMatch(qdrantDockerfile, /record_package "\$source_target"/);
assert.match(
  qdrantDockerfile,
  /--only-upgrade \\\r?\n\s+libc6=2\.41-12\+deb13u6 \\\r?\n\s+libc-bin=2\.41-12\+deb13u6 \\\r?\n[\s\S]*\[ "\$\(dpkg-query -W -f='\$\{Version\}' libc6\)" = 2\.41-12\+deb13u6 \][\s\S]*\[ "\$\(dpkg-query -W -f='\$\{Version\}' libc-bin\)" = 2\.41-12\+deb13u6 \]/u,
);
assert.match(qdrantDockerfile, /resolved_interpreter/);
assert.match(
  qdrantDockerfile,
  /case "\$binary_package" in ''\|\*\[!a-z0-9\+\.-\]\*\) exit 1/,
);
assert.match(
  qdrantDockerfile,
  /owner_field !~ \/\^\[a-z0-9\]\[a-z0-9\+\.-\]\*\(:\[a-z0-9\]\[a-z0-9-\]\*\)\?\(, /,
);
assert.match(qdrantDockerfile, /split\(owner_field, package_names, ", "\)/);
assert.match(
  qdrantDockerfile,
  /sub\(\/:\[a-z0-9\]\[a-z0-9-\]\*\$\/, "", package_names\[package_index\]\)/,
);
assert.match(qdrantDockerfile, /package_names\[package_index\] in seen_packages/);
assert.match(qdrantDockerfile, /\[ "\$package_count" = "\$unique_package_count" \]/);
assert.match(qdrantDockerfile, /for binary_package in \$binary_packages; do/);

const usrmergeDiversionContract = qdrantDockerfile.slice(
  qdrantDockerfile.indexOf('diversion_package=$(printf'),
  qdrantDockerfile.indexOf('resolved_path=$(readlink -f "$queried_path")'),
);
assert.match(
  qdrantDockerfile,
  /\[ "\$ownership_lines" = 2 \]/,
  'usrmerge diversion ownership must be one exact from/to pair',
);
assert.match(
  usrmergeDiversionContract,
  /diversion_binary_package=\$\{diversion_package%%:\*\}/,
  'usrmerge diversion package must be normalized before allow-listing',
);
assert.match(
  usrmergeDiversionContract,
  /\[ "\$diversion_package" = "\$diversion_binary_package:\$diversion_architecture" \]/,
  'usrmerge diversion package architecture must have one canonical separator',
);
assert.match(
  usrmergeDiversionContract,
  /diversion_directory=\$\{queried_path%\/\*\}/,
  'usrmerge diversion must retain the queried path directory',
);
assert.match(
  usrmergeDiversionContract,
  /diversion_basename=\$\{queried_path##\*\/\}/,
  'usrmerge diversion must isolate the queried path basename',
);
assert.match(
  usrmergeDiversionContract,
  /\[ "\$diversion_directory\/\$diversion_basename" = "\$queried_path" \]/,
  'usrmerge diversion must reject paths outside the derived sibling-path form',
);
assert.match(
  usrmergeDiversionContract,
  /case "\$queried_path" in[\s\S]*\/lib\|\/lib64\)[\s\S]*expected_diversion_path="\/\.\$diversion_basename\.usr-is-merged"/u,
  'top-level usrmerge links must use Debian trixie\'s leading-dot sibling',
);
assert.match(
  usrmergeDiversionContract,
  /\/lib\/\*\|\/lib64\/\*\)[\s\S]*case "\$diversion_directory" in \/lib\|\/lib64\)[\s\S]*expected_diversion_path="\$queried_path\.usr-is-merged"/u,
  'direct legacy loader links must use Debian trixie\'s suffix sibling',
);
assert.match(
  usrmergeDiversionContract,
  /expected_diversion_package=base-files;[\s\S]*expected_diversion_package=libc6;/u,
  'each usrmerge layout must retain its exact Debian package owner',
);
assert.equal(
  usrmergeDiversionContract.split('$expected_diversion_path').length - 1,
  2,
  'the dpkg-query record and dpkg-divert truename must match the one derived path',
);
assert.doesNotMatch(
  usrmergeDiversionContract,
  /expected_diversion_path="\$diversion_directory\/\.\$diversion_basename\.usr-is-merged"/,
  'direct legacy links must not be mistaken for top-level leading-dot diversions',
);

const usrmergeResolvedTargetContract = qdrantDockerfile.slice(
  qdrantDockerfile.indexOf('case "$diversion_object_type" in'),
  qdrantDockerfile.indexOf('      for binary_package in $binary_packages; do'),
);
assert.match(
  usrmergeResolvedTargetContract,
  /directory\)[\s\S]*\[ "\$resolved_path" = "\/usr\$queried_path" \][\s\S]*\[ -d "\$resolved_path" \] && \[ ! -L "\$resolved_path" \]/u,
  'top-level usrmerge links must resolve to the exact non-symlink /usr directory',
);
assert.match(
  usrmergeResolvedTargetContract,
  /file\)[\s\S]*normalized_legacy_path=\/usr\$queried_path;[\s\S]*\[ -L "\$queried_path" \] && \[ -L "\$normalized_legacy_path" \]/u,
  'legacy loader diversion must retain both lexical symlink aliases',
);
assert.match(
  usrmergeResolvedTargetContract,
  /stat -c '%u:%g:%a:%h' "\$queried_path"\)" = '0:0:777:1'/,
  'legacy loader source link metadata must be exact',
);
assert.match(
  usrmergeResolvedTargetContract,
  /case "\$resolved_path" in \/usr\/lib\/\*\|\/usr\/lib64\/\*\) ;; \*\) exit 1 ;; esac/,
  'legacy loader must canonically resolve below a system /usr library root',
);
assert.match(
  usrmergeResolvedTargetContract,
  /\[ -f "\$resolved_path" \] && \[ ! -L "\$resolved_path" \][\s\S]*stat -c '%u:%g:%a:%h' "\$resolved_path"\)" = '0:0:755:1'/u,
  'legacy loader must resolve to one exact root-owned executable file',
);
assert.match(
  usrmergeResolvedTargetContract,
  /awk -F ': ' -v expected_path="\$resolved_path"[\s\S]*NF != 2 \|\| \$2 != expected_path \{ exit 1 \}[\s\S]*\$1 !~ \/\^\[a-z0-9\]/u,
  'resolved object owner must be parsed as one exact dpkg package/path record',
);
assert.match(
  usrmergeResolvedTargetContract,
  /binary_packages=\$diversion_binary_package;[\s\S]*\[ "\$\{resolved_package%%:\*\}" = "\$binary_packages" \]/u,
  'diversion and resolved object must have the same binary package owner',
);

function deriveUsrmergeDiversion(queriedPath) {
  return spawnSync(bashCommand, [
    '-c',
    [
      'set -e',
      'queried_path="$1"',
      'diversion_directory=${queried_path%/*}',
      'diversion_basename=${queried_path##*/}',
      '[ -n "$diversion_basename" ]',
      '[ "$diversion_directory/$diversion_basename" = "$queried_path" ]',
      'case "$queried_path" in',
      '  /lib|/lib64)',
      '    [ -z "$diversion_directory" ]',
      '    expected_diversion_path="/.$diversion_basename.usr-is-merged"',
      '    expected_diversion_package=base-files',
      '    diversion_object_type=directory',
      '    ;;',
      '  /lib/*|/lib64/*)',
      '    case "$diversion_directory" in /lib|/lib64) ;; *) exit 1 ;; esac',
      '    case "$diversion_basename" in [a-zA-Z0-9]*) ;; *) exit 1 ;; esac',
      '    case "$diversion_basename" in *[!a-zA-Z0-9+._-]*) exit 1 ;; esac',
      '    expected_diversion_path="$queried_path.usr-is-merged"',
      '    expected_diversion_package=libc6',
      '    diversion_object_type=file',
      '    ;;',
      '  *) exit 1 ;;',
      'esac',
      'printf "%s\\t%s\\t%s\\n" "$expected_diversion_path" "$expected_diversion_package" "$diversion_object_type"',
    ].join('\n'),
    'qdrant-usrmerge-diversion',
    queriedPath,
  ], { encoding: 'utf8', windowsHide: true });
}

for (const [queriedPath, expectedContract] of [
  ['/lib', '/.lib.usr-is-merged\tbase-files\tdirectory'],
  ['/lib64', '/.lib64.usr-is-merged\tbase-files\tdirectory'],
  [
    '/lib/ld-linux-aarch64.so.1',
    '/lib/ld-linux-aarch64.so.1.usr-is-merged\tlibc6\tfile',
  ],
  [
    '/lib64/ld-linux-x86-64.so.2',
    '/lib64/ld-linux-x86-64.so.2.usr-is-merged\tlibc6\tfile',
  ],
]) {
  const derived = deriveUsrmergeDiversion(queriedPath);
  assert.equal(derived.status, 0, derived.stderr);
  assert.equal(derived.stdout.trim(), expectedContract);
}
for (const malformedPath of [
  'lib64',
  '/usr/lib',
  '/lib/',
  '/lib/.hidden-loader',
  '/lib/../ld-linux-aarch64.so.1',
  '/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1',
  '/lib/ld linux-aarch64.so.1',
]) {
  assert.notEqual(
    deriveUsrmergeDiversion(malformedPath).status,
    0,
    `accepted malformed usrmerge diversion source: ${malformedPath}`,
  );
}

const resolvedOwnerParserMatch = qdrantDockerfile.match(
  /resolved_package=\$\(printf '%s\\n' "\$resolved_ownership" \\\r?\n\s*\| awk -F ': ' -v expected_path="\$resolved_path" ' \\\r?\n([\s\S]*?)'\); \\/u,
);
assert.ok(resolvedOwnerParserMatch, 'Qdrant resolved diversion owner parser was not found');
const resolvedOwnerParserProgram = resolvedOwnerParserMatch[1].replace(/ \\\r?\n/g, '\n');

function parseResolvedDpkgOwner(ownership, expectedPath) {
  return spawnSync(bashCommand, [
    '-c',
    [
      'set -e',
      'ownership=$(cat)',
      '[ "$(printf "%s\\n" "$ownership" | wc -l | tr -d "[:space:]")" = 1 ]',
      'printf "%s\\n" "$ownership" | awk -F ": " -v expected_path="$1" "$2"',
    ].join('\n'),
    'qdrant-resolved-diversion-owner-parser',
    expectedPath,
    resolvedOwnerParserProgram,
  ], {
    input: ownership,
    encoding: 'utf8',
    windowsHide: true,
  });
}

for (const [ownership, expectedPath, expectedPackage] of [
  ['base-files: /usr/lib64\n', '/usr/lib64', 'base-files'],
  [
    'libc6:arm64: /usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1\n',
    '/usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1',
    'libc6:arm64',
  ],
]) {
  const parsed = parseResolvedDpkgOwner(ownership, expectedPath);
  assert.equal(parsed.status, 0, parsed.stderr);
  assert.equal(parsed.stdout.trim(), expectedPackage);
}
for (const [ownership, expectedPath] of [
  ['libc6:arm64: /usr/lib/not-the-loader\n', '/usr/lib/ld-linux-aarch64.so.1'],
  ['libc6, base-files: /usr/lib64\n', '/usr/lib64'],
  ['libc6:arm64: /usr/lib/loader\nbase-files: /usr/lib/loader\n', '/usr/lib/loader'],
  ['Libc6:arm64: /usr/lib/loader\n', '/usr/lib/loader'],
  ['libc6:arm64: /usr/lib/loader: forged\n', '/usr/lib/loader'],
]) {
  const parsed = parseResolvedDpkgOwner(ownership, expectedPath);
  assert.notEqual(parsed.status, 0, `accepted malformed resolved ownership: ${ownership}`);
}

const ownerParserMatch = qdrantDockerfile.match(
  /\| awk -F ': ' -v expected_path="\$queried_path" ' \\\r?\n([\s\S]*?)'\); \\/,
);
assert.ok(ownerParserMatch, 'Qdrant dpkg owner parser was not found');
const ownerParserProgram = ownerParserMatch[1].replace(/ \\\r?\n/g, '\n');

function parseDpkgPathOwners(ownership, expectedPath = '/usr/lib') {
  return spawnSync(bashCommand, [
    '-c',
    'exec awk -F ": " -v expected_path="$1" "$2"',
    'qdrant-dpkg-owner-parser',
    expectedPath,
    ownerParserProgram,
  ], {
    input: ownership,
    encoding: 'utf8',
    windowsHide: true,
  });
}

for (const [ownership, expectedPackages] of [
  ['openssl: /usr/lib\n', ['openssl']],
  ['openssl, libunwind8: /usr/lib\n', ['openssl', 'libunwind8']],
  ['openssl:amd64, libunwind8:amd64: /usr/lib\n', ['openssl', 'libunwind8']],
]) {
  const parsed = parseDpkgPathOwners(ownership);
  assert.equal(parsed.status, 0, parsed.stderr);
  assert.deepEqual(parsed.stdout.trim().split('\n'), expectedPackages);
}

for (const malformedOwnership of [
  'openssl: /usr/share/not-lib\n',
  'openssl,libunwind8: /usr/lib\n',
  'openssl, : /usr/lib\n',
  'openssl, openssl: /usr/lib\n',
  ', openssl: /usr/lib\n',
  'OpenSSL: /usr/lib\n',
]) {
  const parsed = parseDpkgPathOwners(malformedOwnership);
  assert.notEqual(parsed.status, 0, `accepted malformed ownership: ${malformedOwnership}`);
}
assert.match(workflow, /docker volume create[\s\S]*diva-player-ci-qdrant-audit:current[\s\S]*--user 1000:1000[\s\S]*--read-only/);
assert.match(program, /MapHealthEndpoints\(\)/);
assert.match(healthEndpoints, /MapGet\("\/api\/ready"/);
assert.match(healthEndpoints, /DisableRateLimiting\(\)/);
assert.match(program, /isTrustedGatewayProxy/);
assert.match(program, /MaxRequestBodySize = 1 \* 1024 \* 1024/);
assert.match(program, /UseMiddleware<PublicIngressSecurityMiddleware>\(pagesProxyKey\)/);
assert.match(program, /UseMiddleware<ApiBulkheadMiddleware>\(\)/);
assert.ok(
  program.indexOf('app.UseRateLimiter();') < program.indexOf('app.UseMiddleware<ApiBulkheadMiddleware>();'),
  'client rate limiting must run before aggregate load shedding',
);
assert.match(bulkheadMiddleware, /_databaseConnectionBudget\.EnterRequestScope\(\)/);
assert.match(dbService, /_connectionBudget\.AcquireConnectionAsync\(cancellationToken\)/);
assert.match(bulkheadProbe, /probeBypass\('\/api\/ready', 'ready'\)/);
assert.match(bulkheadProbe, /probeBypass\('\/api\/health', 'ok'\)/);
assert.match(bulkheadProbe, /Promise\.all\(\[burst, probes\]\)/);
assert.match(ingressMiddleware, /FixedTimeEquals/);
assert.match(readinessProbeService, /MaximumSnapshotAge = TimeSpan\.FromSeconds\(15\)/);
assert.match(readinessProbeService, /EnterReadinessScope\(\)/);
assert.match(operationalHealthProbeService, /EnterMaintenanceScope\(\)/);
assert.match(operationalHealthProbeService, /_maintenanceGate\.EnterAsync\(timeout\.Token\)/);
assert.match(warmup, /EnterMaintenanceScope\(\)/);
assert.match(healthEndpoints, /ApiReadinessProbeService\.MaximumSnapshotAge/);
const readinessHandler = healthEndpoints.match(
  /private static IResult GetReadinessAsync\([\s\S]*?internal static ReadinessEndpointResponse/,
)?.[0];
assert.ok(readinessHandler, 'readiness snapshot handler contract was not found');
assert.doesNotMatch(readinessHandler, /CheckHealthAsync/);
assert.match(operationalHealthProbeService, /ProbeInterval = TimeSpan\.FromMinutes\(5\)/);
assert.match(operationalHealthProbeService, /MaximumSnapshotAge = TimeSpan\.FromMinutes\(15\)/);
const operationalHealthHandler = healthEndpoints.match(
  /private static IResult GetHealth\([\s\S]*?internal static OperationalHealthEndpointResponse/,
)?.[0];
assert.ok(operationalHealthHandler, 'operational health snapshot handler contract was not found');
assert.doesNotMatch(operationalHealthHandler, /CheckHealthAsync|CheckDiscoveryQualityAsync|CheckAudioFeatureHealthAsync/);
assert.match(runtimeTelemetryService, /api_runtime_metrics/);
assert.doesNotMatch(quickTunnelSync, /PAGES_ORIGIN_PROOF_KEY|Authorization: Bearer/);
assert.match(quickTunnelSyncHelper, /PAGES_ORIGIN_PROOF_KEY/);
assert.match(quickTunnelSyncHelper, /hmac\.new/);
assert.doesNotMatch(quickTunnelSync, /origin updated: \$tunnel_url/);
assert.match(quickTunnelUnit, /SuccessExitStatus=143/);
assert.match(startDevSbc, /PagesApiBase = "https:\/\/diva-player\.pages\.dev\/backend-api"/);
assert.match(startDevSbc, /\$apiTarget = \$PagesApiBase\.TrimEnd\('\/'\)/);
assert.doesNotMatch(startDevSbc, /\$apiTarget = "\$cloudflareUrl\/backend-api"/);
assert.match(compose, /Recommender__SearchCacheSizeMiB: "64"/);
assert.match(compose, /start_period: 180s/);
assert.match(compose, /Recommender__SearchCacheEntrySizeMiB: "8"/);
assert.match(compose, /Recommender__ObjectCacheSizeMiB: "160"/);
assert.match(compose, /Recommender__ObjectCacheEntrySizeMiB: "16"/);
assert.match(appsettings, /"SearchCacheSizeMiB": 64/);
assert.match(appsettings, /"SearchCacheEntrySizeMiB": 8/);
assert.match(appsettings, /"ObjectCacheSizeMiB": 160/);
assert.match(appsettings, /"ObjectCacheEntrySizeMiB": 16/);
assert.match(appsettings, /"AggregatePermitLimit": 6/);
assert.match(appsettings, /"DatabaseConnectionReserve": 4/);
assert.match(backendEnvExample, /DIVA_API_AGGREGATE_CONCURRENCY=6/);
assert.match(searchResponseCache, /trending_cache_refresh_failed/);
assert.match(dbService, /_searchCache\.GetOrCreateAsync/);
assert.match(dbService, /_searchCache\.GetOrCreateRankingAsync/);
assert.match(
  dbService,
  /cacheLoadCancellationToken\s*=>\s*ExecuteSongSearchAsync\(request, cacheLoadCancellationToken\)/,
);
assert.match(
  dbService,
  /cacheLoadCancellationToken\s*=>\s*LoadTrendingPageAsync\(request, forceRefresh, cacheLoadCancellationToken\)/,
);
// Pages within the ranked-list depth are cut from one cached ranking, and
// every global filter setting is cut from the same unfiltered ranking.
assert.match(dbService, /listRequest = request\.WithoutGlobalFilters\(\)/);
assert.match(dbService, /listRequest\.RankedListCacheKey\(depth\)/);
assert.match(dbService, /TrendingSqlOutput\.RankedList/);
assert.doesNotMatch(dbService, /\bOpen(?:Async)?\(\)/);
assert.doesNotMatch(dbService, /\bExecute(?:Reader|Scalar|NonQuery)Async\(\)/);
assert.doesNotMatch(dbService, /\bReadAsync\(\)/);
assert.match(dbService, /RecommendationObjectCache _objectCache/);
assert.match(dbService, /platform_view_weight_profile/);
assert.match(dbService, /knowledge_map_catalog_v1/);
assert.match(dbService, /\$"metadata-relationship:\{seedSongId\}:\{normalizedLimit\}"/);
assert.match(dbService, /\$"diverse-fallback:\{seedSongId\}:\{normalizedLimit\}"/);
assert.doesNotMatch(dbService, /_cache\.(?:TryGetValue|Set)/);
assert.match(dbService, /TimeSpan\.FromMinutes\(30\)/);
assert.match(dbService, /TimeSpan\.FromMinutes\(15\)/);
assert.doesNotMatch(dbService, /CachedSongSearch|song-search:v2|_searchRefreshes|CachedTrending|_trendingRefreshes|\bIMemoryCache\b/);
assert.doesNotMatch(program, /X-Diva-Ranking-Cache/);
assert.match(program, /!double\.IsFinite\(bpmFrom\.Value\)/);
assert.match(program, /!double\.IsFinite\(bpmTo\.Value\)/);
assert.match(apiTestsProject, /PackageReference Include="xunit"/);
assert.match(
  workflow,
  /  build:\n[\s\S]*?      - uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n        with:\n          fetch-depth: 2\n/u,
);
assert.match(workflow, /dotnet-version: '10\.0\.404'/u);
assert.match(workflow, /dotnet restore diva-player\.sln --locked-mode/u);
assert.match(workflow, /dotnet build backend\/api\/VocadbRecommender\/VocadbRecommender\.csproj --configuration Release --no-restore/u);
assert.match(workflow, /dotnet test backend\/api\/VocadbRecommender\.Tests\/VocadbRecommender\.Tests\.csproj --configuration Release --no-restore/u);
// That every scripts/test-* file runs in CI is checked by
// test-ci-runs-every-test-script.mjs, so this only keeps that check running.
assert.match(workflow, /run: node scripts\/test-ci-runs-every-test-script\.mjs/u);
assert.match(workflow, /trivy_\$\{TRIVY_VERSION\}_Linux-64bit\.tar\.gz/u);
assert.match(workflow, /2ae6fe3ee734b7fdf11335663e18c75ea12dccc76062f09f164a3b0f8be4371a/u);
assert.match(workflow, /d89bcc6510a267f11b773398cbf1be5520ce39f9e8b6633178c4487f05b7d791/u);
assert.match(
  workflow,
  /name: Preserve deployable image scan evidence\s+if: always\(\)\s+uses: actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9[\s\S]*?scanner\.identity[\s\S]*?cache\/db\/metadata\.json[\s\S]*?\/report\.json[\s\S]*?\/receipt\.json[\s\S]*?retention-days: 30/u,
);
assert.doesNotMatch(
  workflow.match(/name: Preserve deployable image scan evidence[\s\S]*?retention-days: 30/u)?.[0] ?? '',
  /trivy\.db/u,
);
assert.match(sbcTrivyInstaller, /trivy_0\.74\.0_Linux-ARM64\.tar\.gz/u);
assert.match(sbcTrivyInstaller, /b94ce1976bbf3c15b514b605ee88be7c6d94a29be2302847ff01cb794d47aad5/u);
assert.match(sbcTrivyInstaller, /fed2c9ca7d27191ada34524b5eaf5216a845c6d6f3246143c3b475552ffe5358/u);
assert.match(sbcTrivyInstaller, /02:00:b7:00/u);
assert.match(sbcTrivyInstaller, /stat -c '%u:%g:%a:%h'/u);
assert.match(sbcTrivyInstaller, /0:0:555:1/u);
assert.match(workflow, /actions\/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7\.1\.0/);
assert.doesNotMatch(workflow, /uses: actions\/[a-z-]+@v\d/);
assert.match(workflow, /npm audit --omit=dev --audit-level=high/);
assert.match(workflow, /package --vulnerable --include-transitive/);
assert.match(workflow, /python-version: '3\.10'/);
const databaseRoleContractStep = workflow.match(
  /      - name: Database schema and model guard contract[\s\S]*?      - name: Remove PostgreSQL CI runtime/u,
)?.[0] ?? '';
assert.equal(
  (databaseRoleContractStep.match(/0018_runtime_database_roles\.sql/g) ?? []).length,
  2,
  'the runtime-role migration must be reapplied twice before ACL reconciliation',
);
assert.equal(
  (databaseRoleContractStep.match(/0025_reconcile_runtime_role_migration_history_acl\.sql/g) ?? []).length,
  1,
  'the migration-history ACL reconciliation must run once after role reapplication',
);
assert.match(
  databaseRoleContractStep,
  /expected_migrations="\$\(awk 'END \{ print NR \}' backend\/database\/migrations\/migration-manifest\.tsv\)"/,
);
assert.match(
  databaseRoleContractStep,
  /actual_migration_state="\$\(psql[\s\S]*FROM schema_migrations"\)/,
);
assert.match(
  databaseRoleContractStep,
  /test "\$actual_migration_state" = "\$expected_migration_state"/,
);
const secondRuntimeRoleReapply = databaseRoleContractStep.lastIndexOf(
  '0018_runtime_database_roles.sql',
);
const runtimeRoleAclReconciliation = databaseRoleContractStep.indexOf(
  '0025_reconcile_runtime_role_migration_history_acl.sql',
);
const runtimeRestoreAcls = databaseRoleContractStep.indexOf(
  'scripts/postgres-restore-runtime-acls.sql',
);
const runtimeRoleContract = databaseRoleContractStep.indexOf(
  'test-database-role-contract.sql',
);
assert.ok(
  secondRuntimeRoleReapply >= 0
    && runtimeRoleAclReconciliation > secondRuntimeRoleReapply
    && runtimeRestoreAcls > runtimeRoleAclReconciliation
    && runtimeRoleContract > runtimeRestoreAcls,
  'the role contract must see the restored production ACLs, not the bare 0018 defaults',
);
assert.match(
  databaseRoleContractStep,
  /UPDATE public\.sync_state[\s\S]*?youtube_quota_policy_v2[\s\S]*?0026_youtube_quota_reservations\.sql[\s\S]*?0027_enable_youtube_view_quota\.sql[\s\S]*?0029_youtube_view_quota_safety\.sql[\s\S]*?test-youtube-quota\.sh/,
);
assert.match(workflow, /Validate Cloudflare credentials/);
assert.match(workflow, /Cloudflare deployment requires CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID/);
assert.doesNotMatch(workflow, /Cloudflare deployment skipped/);
assert.ok((workflow.match(/npm run test:e2e:pages-nico -- https:\/\/diva-player\.pages\.dev\//g)?.length ?? 0) >= 1);
assert.match(workflow, /verify_nico_smoke\(\) \{[\s\S]*?npm run test:e2e:pages-nico[\s\S]*?sleep 15/);
assert.match(workflow, /verify_public_health\(\) \{[\s\S]*?for attempt in \$\(seq 1 6\)[\s\S]*?Production public health has not converged/);
assert.match(workflow, /verify_nico_smoke\(\) \{[\s\S]*?for attempt in \$\(seq 1 3\)[\s\S]*?Production Nico autoplay smoke has not converged/);
assert.match(workflow, /wait-production[\s\S]*?--attempts 18[\s\S]*?--interval-ms 10000/);
assert.match(workflow, /rollback-production[\s\S]*?--attempts 18[\s\S]*?--interval-ms 10000/);
const deployJobStart = workflow.indexOf('  deploy-cloudflare:');
const deployStepsStart = workflow.indexOf('\n    steps:', deployJobStart);
assert.notEqual(deployJobStart, -1);
assert.notEqual(deployStepsStart, -1);
assert.doesNotMatch(workflow.slice(deployJobStart, deployStepsStart), /^    env:/m);
for (const route of [
  '/api/recommend',
  '/api/recommend/producer',
  '/api/recommend/similar',
  '/api/recommend/metadata',
  '/api/recommend/audio',
  '/api/recommend/multi',
  '/api/recommend/dig',
  '/api/songs/trending',
  '/api/songs/search',
]) {
  const method = route === '/api/recommend/multi' || route === '/api/recommend/dig'
    ? 'MapPost'
    : 'MapGet';
  const start = program.indexOf(`app.${method}("${route}"`);
  assert.notEqual(start, -1, `${route} endpoint was not found`);
  const nextEndpoint = program.indexOf('\napp.Map', start + route.length + 2);
  const endpoint = program.slice(start, nextEndpoint === -1 ? program.length : nextEndpoint);
  assert.match(endpoint, /CancellationToken cancellationToken/, `${route} must bind RequestAborted`);
  assert.ok(
    (endpoint.match(/\bcancellationToken\b/g) ?? []).length >= 2,
    `${route} must pass RequestAborted to its service call`,
  );
}
for (const endpointName of ['GetSongsByIdsAsync', 'GetCloseSpellingAsync', 'GetExternalViewsAsync', 'GetViewHistoryAsync']) {
  const marker = `private static async Task<IResult> ${endpointName}`;
  const start = songReadEndpoints.indexOf(marker);
  assert.notEqual(start, -1, `${endpointName} was not found`);
  const nextEndpoint = songReadEndpoints.indexOf('\n    private static async Task<IResult>', start + marker.length);
  const endpoint = songReadEndpoints.slice(
    start,
    nextEndpoint === -1 ? songReadEndpoints.length : nextEndpoint,
  );
  assert.match(endpoint, /CancellationToken cancellationToken/);
  assert.ok((endpoint.match(/\bcancellationToken\b/g) ?? []).length >= 2);
}
const qdrantCalls = qdrantService.match(/_client\.(?:Retrieve|Search)Async\([\s\S]*?\);/g) ?? [];
assert.ok(qdrantCalls.length > 0, 'Qdrant calls were not found');
for (const call of qdrantCalls)
  assert.match(call, /cancellationToken: cancellationToken/);
assert.match(qdrantService, /catch when \(!cancellationToken\.IsCancellationRequested\)/);
assert.match(recommendService, /RecommendAsync\([\s\S]*?CancellationToken cancellationToken\)/);
assert.match(digDiscoveryService, /DiscoverAsync\([\s\S]*?CancellationToken cancellationToken/);
const rankingEndpoint = program.match(
  /app\.MapGet\("\/api\/songs\/trending"[\s\S]*?app\.MapGet\("\/api\/songs\/search"/,
)?.[0];
assert.ok(rankingEndpoint, 'ranking endpoint contract was not found');
assert.ok(
  rankingEndpoint.indexOf('excludedTypes.Count > 20') < rankingEndpoint.indexOf('GetTrendingSongsJsonAsync'),
  'raw ranking filter validation must run before canonical cache normalization',
);
const externalViewsEndpoint = songReadEndpoints.match(
  /private static async Task<IResult> GetExternalViewsAsync\([\s\S]*?\n    }\n\n    private static async Task<IResult> GetViewHistoryAsync/,
)?.[0];
assert.ok(externalViewsEndpoint, 'external views endpoint contract was not found');
assert.match(externalViewsEndpoint, /rawIds\.Length > 500/);
assert.match(externalViewsEndpoint, /CancellationToken cancellationToken/);
assert.match(externalViewsEndpoint, /GetExternalViewCountsAsync\(idList, cancellationToken\)/);
assert.doesNotMatch(externalViewsEndpoint, /GetSongInfoBatchAsync/);
const externalViewsQuery = memberOf(
  dbService,
  'public async Task<Dictionary<int, ExternalViewCounts>> GetExternalViewCountsAsync(',
);
assert.ok(externalViewsQuery, 'lightweight external views query contract was not found');
assert.match(externalViewsQuery, /ExecuteReaderAsync\(cancellationToken\)/);
assert.match(externalViewsQuery, /ReadAsync\(cancellationToken\)/);
const audioHealthQuery = memberOf(dbService, 'public async Task<AudioFeatureHealth> CheckAudioFeatureHealthAsync(');
assert.ok(audioHealthQuery, 'audio feature health query contract was not found');
assert.match(audioHealthQuery, /s\.original_version_id/);
assert.match(audioHealthQuery, /h\.original_version_id IS NOT NULL/);
assert.match(audioHealthQuery, /sa_orig\.song_id = h\.original_version_id/);
assert.doesNotMatch(audioHealthQuery, /raw_json/);
assert.match(warmup, /PeriodicTimer\(RefreshInterval\b/);
assert.match(warmup, /forceRefresh: true/);
// TrendingRankingLiveTests runs the ranking on PostgreSQL and checks its
// numbers. Only what a result cannot show is read here: the planner hints that
// keep the 21-day history from being written out twice, and the time limit.
const rankingQuery = memberOf(dbService, 'internal async Task<string> ExecuteTrendingSqlAsync(');
assert.match(rankingQuery, /history_observation_groups AS NOT MATERIALIZED/);
assert.equal((rankingQuery.match(/FROM history_observation_groups h/g) ?? []).length, 1);
assert.match(rankingQuery, /history_filled AS NOT MATERIALIZED/);
assert.equal((rankingQuery.match(/FROM history_filled h/g) ?? []).length, 1);
assert.match(dbService, /history_windows AS MATERIALIZED/);
assert.match(dbService, /cmd\.CommandTimeout = normalizedMode is "weekly" or "surge" \? 90 : 30/);
assert.doesNotMatch(dbService, /surge_debug_sql/);
assert.ok(
  schema.includes('ADD COLUMN IF NOT EXISTS youtube_views')
    && schema.includes('songs_youtube_views_search_idx')
    &&
  schema.indexOf('ADD COLUMN IF NOT EXISTS youtube_views') < schema.indexOf('songs_youtube_views_search_idx'),
  'fresh schema must add external view columns before creating their indexes',
);
assert.match(schema, /song_discovery_quality_model_version_insert_guard/);
assert.match(schema, /song_discovery_quality_model_version_update_guard/);
assert.match(modelGuardMigration, /expected_model_version\s+TEXT NOT NULL/);
assert.match(modelGuardMigration, /expected_model_version = 'heuristic-v' \|\| expected_revision::text/);
assert.match(modelGuardMigration, /FOR SHARE/);
assert.match(modelGuardMigration, /REFERENCING NEW TABLE AS new_quality_rows/);
assert.match(modelGuardMigration, /FROM new_quality_rows/);
assert.doesNotMatch(modelGuardMigration, /current_setting|set_config/);
assert.match(healthEndpoints, /snapshot\.Postgres\.Ok[\s\S]*snapshot\.Qdrant\.Ok[\s\S]*snapshot\.DiscoveryQuality\.Ok/);
assert.match(dbService, /unexpected_model_version/);

console.log('PASS rolling deployment topology contract');
