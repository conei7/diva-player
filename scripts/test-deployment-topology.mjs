import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const normalizeNewlines = text => text.replaceAll('\r\n', '\n');

const [
  compose,
  gateway,
  nginx,
  deploy,
  program,
  qdrantBridgeTokenStore,
  publicationMiddleware,
  publicationGuard,
  healthEndpoints,
  songReadEndpoints,
  serviceRegistration,
  warmup,
  dbService,
  recommenderOptions,
  searchRequest,
  rankingRequest,
  searchResponseCache,
  recommendationObjectCache,
  qdrantService,
  recommendService,
  digDiscoveryService,
  markovService,
  youtubePlaylistService,
  nicoPlaylistService,
  appsettings,
  workflow,
  apiProject,
  apiTestsProject,
  schema,
  modelGuardMigration,
  modelGuardIntegration,
  readinessProbeService,
  operationalHealthProbeService,
  runtimeTelemetryService,
  namedTunnelRunner,
  namedTunnelUnit,
  tunnelAdmin,
  quickTunnelSync,
  quickTunnelSyncHelper,
  quickTunnelUnit,
  runtimeRoleMigration,
  apiSettings,
  backendEnvExample,
  discoveryEligibleLookupMigration,
  ingressMiddleware,
  bulkheadMiddleware,
  databaseConnectionBudget,
  spaFallback,
  startDevSbc,
  bulkheadProbe,
  statefulHardening,
  backupAttester,
  qdrantDockerfile,
] = (await Promise.all([
  readFile(new URL('../backend/docker-compose.yml', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api-gateway/haproxy.cfg', import.meta.url), 'utf8'),
  readFile(new URL('../nginx.conf', import.meta.url), 'utf8'),
  readFile(new URL('./deploy-sbc-api-rolling.sh', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Program.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/QdrantBridgeProbeTokenStore.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/RecommendationPublicationMiddleware.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/RecommendationPublicationGuard.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Endpoints/HealthEndpoints.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Endpoints/SongReadEndpoints.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/ApiServiceRegistration.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/ApiWarmupService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/DbService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/RecommenderOptions.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/SongSearchRequest.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/RankingRequest.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/SearchResponseCache.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/RecommendationObjectCache.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/QdrantService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/RecommendService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/DigDiscoveryService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/MarkovService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/YouTubePlaylistService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/NicoPlaylistService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/appsettings.json', import.meta.url), 'utf8'),
  readFile(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/VocadbRecommender.csproj', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender.Tests/VocadbRecommender.Tests.csproj', import.meta.url), 'utf8'),
  readFile(new URL('../backend/database/schema.sql', import.meta.url), 'utf8'),
  readFile(new URL('../backend/database/migrations/0017_discovery_quality_model_guard.sql', import.meta.url), 'utf8'),
  readFile(new URL('./test-discovery-quality-model-guard.sql', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/ApiReadinessProbeService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/ApiOperationalHealthProbeService.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Services/ApiRuntimeTelemetryService.cs', import.meta.url), 'utf8'),
  readFile(new URL('./run-cloudflare-named-tunnel.sh', import.meta.url), 'utf8'),
  readFile(new URL('./diva-cloudflare-named-tunnel.service', import.meta.url), 'utf8'),
  readFile(new URL('../functions/tunnel-admin/update.js', import.meta.url), 'utf8'),
  readFile(new URL('./sync-quick-tunnel-to-cloudflare.sh', import.meta.url), 'utf8'),
  readFile(new URL('./sync-quick-tunnel-to-cloudflare.py', import.meta.url), 'utf8'),
  readFile(new URL('./diva-cloudflare-tunnel.service', import.meta.url), 'utf8'),
  readFile(new URL('../backend/database/migrations/0018_runtime_database_roles.sql', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/appsettings.json', import.meta.url), 'utf8'),
  readFile(new URL('../backend/.env.example', import.meta.url), 'utf8'),
  readFile(new URL('../backend/database/migrations/0021_discovery_eligible_song_lookup.sql', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/PublicIngressSecurityMiddleware.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Middleware/ApiBulkheadMiddleware.cs', import.meta.url), 'utf8'),
  readFile(new URL('../backend/api/VocadbRecommender/Middleware/ApiDatabaseConnectionBudget.cs', import.meta.url), 'utf8'),
  readFile(new URL('../functions/[[path]].js', import.meta.url), 'utf8'),
  readFile(new URL('./start-dev-sbc.ps1', import.meta.url), 'utf8'),
  readFile(new URL('./probe-api-bulkhead.mjs', import.meta.url), 'utf8'),
  readFile(new URL('./harden-sbc-stateful-services.sh', import.meta.url), 'utf8'),
  readFile(new URL('./attest-disaster-backup-payloads.py', import.meta.url), 'utf8'),
  readFile(new URL('../backend/qdrant/Dockerfile', import.meta.url), 'utf8'),
])).map(normalizeNewlines);
const staticHeaders = normalizeNewlines(await readFile(new URL('../public/_headers', import.meta.url), 'utf8'));
const sbcTrivyInstaller = normalizeNewlines(await readFile(
  new URL('./install-sbc-trivy.sh', import.meta.url),
  'utf8',
));
const sbcBridgePublisher = normalizeNewlines(await readFile(
  new URL('./sbc-api-bridge-publication.py', import.meta.url),
  'utf8',
));
const sbcBridgeProducer = normalizeNewlines(await readFile(
  new URL('./sbc-api-bridge-receipt.py', import.meta.url),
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
assert.match(postgresMigrateDockerfile, /postgresql16-client=16\.16-r0/);
assert.match(postgresMigrateDockerfile, /USER 65534:65534/);
assert.match(postgresMigrateDockerfile, /ENTRYPOINT \["psql"\]/);
assert.doesNotMatch(postgresMigrateDockerfile, /COPY|apk upgrade/);
assert.match(postgresMigrateDockerfile, /test ! -e \/usr\/local\/bin\/gosu/);
assert.deepEqual(databaseDockerignore.trim().split('\n'), [
  '*',
  '!Dockerfile.pgvector',
  '!Dockerfile.migrate',
  '!schema.sql',
]);
assert.match(webDockerignore, /(?:^|\n)\*\*\/__pycache__\/(?:\n|$)/);
assert.match(webDockerfile, /node:22\.22\.2-alpine@sha256:8ea2348b068a9544dae7317b4f3aafcdc032df1647bb7d768a05a5cad1a7683f/);
assert.match(webDockerfile, /nginxinc\/nginx-unprivileged:alpine@sha256:901e944d1f4fc2bd077e8f5568b98c1f6f8cdacf6b97a87747c43134a339b9a7/);
assert.match(apiDockerfile, /aspnet:10\.0-alpine-extra@sha256:637d05adda7e5bd9e5ee940e75ac14da9e3970518de22af748a515a1512b3c77/);
assert.match(apiDockerfile, /sdk:10\.0-alpine@sha256:0294f285d062afacc8b5f6d7febb0cd4ee879320e5585fa15f2f4ebf1feb9ba7/);
assert.match(gatewayDockerfile, /haproxy:3\.0-alpine@sha256:34cc7d1f6142464d7d2b73e2a1eef7392556dbf304160aef543e513cfd9e5162/);
assert.match(
  gatewayDockerfile,
  /USER haproxy\s+RUN GATEWAY_PROXY_KEY=build-time-config-validation-only \\\s+haproxy -c -f \/usr\/local\/etc\/haproxy\/haproxy\.cfg/u,
);
assert.doesNotMatch(webDockerfile, /apk upgrade/u);
assert.match(webDockerfile, /RUN apk update && \\\s+apk add --no-cache/u);
assert.match(
  webDockerfile,
  /apk add --no-cache[\s\S]*libcrypto3=3\.5\.10-r0[\s\S]*libssl3=3\.5\.10-r0[\s\S]*libexpat=2\.10\.0-r0[\s\S]*libx11=1\.8\.14-r0/u,
);
// CVE-2026-107494 and CVE-2026-124709: the Web, API and gateway images share the
// same signed OpenSSL 3.5.10-r0 APKs.
for (const [architecture, cryptoHash, sslHash] of [
  ['x86_64', '4d83ddbbfb98473a7a203abcef0388a1ded210d9e08d9605cc3efb1f5904c817', 'f854b75592662f5cf4057386deda2af70b88cf24c688ab516c45bb08039534a4'],
  ['aarch64', '98038bb712e8e3e9c89e892760c509c4ae2f48a8052d5a5d10973b69c0379ee2', '48f49e5943321632c10d331fe6b27e4e5340df1573f5ee3a42fbe37b63311dc4'],
]) {
  for (const [name, expectedHash] of [['libcrypto3', cryptoHash], ['libssl3', sslHash]]) {
    const file = `${name}-3.5.10-r0.apk`;
    const [web, api, gateway] = await Promise.all([
      readFile(new URL(`../vendor/alpine/v3.24/${architecture}/${file}`, import.meta.url)),
      readFile(new URL(`../backend/api/vendor/alpine/v3.24/${architecture}/${file}`, import.meta.url)),
      readFile(new URL(`../backend/api-gateway/vendor/${architecture}/${file}`, import.meta.url)),
    ]);
    assert.equal(createHash('sha256').update(web).digest('hex'), expectedHash);
    assert.deepEqual(api, web);
    assert.deepEqual(gateway, web, `Gateway and Web must use the same signed ${architecture} ${name} APK`);
    for (const dockerfile of [webDockerfile, apiDockerfile, gatewayDockerfile]) assert.ok(dockerfile.includes(expectedHash));
  }
}
for (const dockerfile of [webDockerfile, apiDockerfile, gatewayDockerfile]) {
  assert.match(dockerfile, /apk add --no-network "\$crypto_apk" "\$ssl_apk"/u);
  assert.match(dockerfile, /crypto_apk="\/tmp\/diva-[a-z]+\/\$arch\/libcrypto3-3\.5\.10-r0\.apk"/u);
  assert.doesNotMatch(dockerfile, /3\.5\.9-r1/u);
}
assert.match(gatewayDockerfile, /for package in libcrypto3 libssl3; do[\s\S]*?\/lib\/apk\/db\/installed\)" = 3\.5\.10-r0/u);
const gatewayDockerignore = await readFile(new URL('../backend/api-gateway/.dockerignore', import.meta.url), 'utf8');
for (const architecture of ['aarch64', 'x86_64']) {
  for (const name of ['libcrypto3', 'libssl3']) {
    assert.ok(gatewayDockerignore.includes(`!vendor/${architecture}/${name}-3.5.10-r0.apk`));
  }
}
// CVE-2026-140044: busybox, busybox-binsh and ssl_client 1.37.0-r32 replace r31 in every v3.24 image.
for (const dockerfile of [webDockerfile, apiDockerfile, gatewayDockerfile]) {
  for (const pin of [
    'x86_64) busybox_sha=5aa726009dd00e4b0f07cc78b8ed7310c02dd628e2cc093cd8d2af577538b88b; binsh_sha=d07c503fd58968b3246c37a03084f053e58aaa81e7317a89983e603e93c30b8b; ssl_client_sha=4e3079af6bfb7ff406283fca446100744543defdbae4baa61b1787028e4d7739',
    'aarch64) busybox_sha=eaeb4010d202044699cf0d58dcf4359bc05091d30cc32f1697daa984a7ec1d00; binsh_sha=532756e34e7416f67a49a95823a37930657edb122b59c43f4c30488558ad52c5; ssl_client_sha=35ae2327d35ec12592ee3e46718dbcb42cac665ec16a1b0b430c331cd4628a97',
    '"https://dl-cdn.alpinelinux.org/alpine/v3.24/main/$arch/$package-1.37.0-r32.apk"',
    'echo "$busybox_sha  /tmp/busybox.apk" | sha256sum -c -;',
    'echo "$binsh_sha  /tmp/busybox-binsh.apk" | sha256sum -c -;',
    'echo "$ssl_client_sha  /tmp/ssl_client.apk" | sha256sum -c -;',
    'apk add --no-network /tmp/busybox.apk /tmp/busybox-binsh.apk /tmp/ssl_client.apk;',
  ]) {
    assert.ok(dockerfile.includes(pin), `v3.24 image must keep ${pin}`);
  }
  assert.match(dockerfile, /for package in busybox busybox-binsh ssl_client; do[\s\S]*?\/lib\/apk\/db\/installed\)" = 1\.37\.0-r32/u);
}
assert.doesNotMatch(apiDockerfile, /apk upgrade/u);
const webApkUpdateStart = webDockerfile.indexOf('RUN apk update &&');
const webCopyStart = webDockerfile.indexOf('\nCOPY --from=build', webApkUpdateStart);
assert.ok(webApkUpdateStart >= 0 && webCopyStart > webApkUpdateStart);
const webApkUpdate = webDockerfile.slice(webApkUpdateStart, webCopyStart);
// CVE-2026-107891: the Web, gateway and API v3.24 runtimes use the same reviewed fix.
for (const [architecture, muslHash, utilsHash] of [
  ['x86_64', 'e142255d0fa397f14318996bc10378093dcc069dc3dd1b6818c8f28a789c21da', '47263d05842c5e12d01e0369e5b5bea51733323501c00ca21968a5102de137ca'],
  ['aarch64', '2e17864102278d9049c3a56f1bceed9e8cf287065617e579325123443daed8a5', 'bb460bdc009e88989bd5adca8a7c8298c339cba99da11c6196c818e042fbaf49'],
]) {
  for (const [name, hash] of [['musl', muslHash], ['musl-utils', utilsHash]]) {
    const apk = await readFile(new URL(`../vendor/alpine/v3.24/${architecture}/${name}-1.2.6-r3.apk`, import.meta.url));
    assert.equal(createHash('sha256').update(apk).digest('hex'), hash);
    for (const dockerfile of [webDockerfile, gatewayDockerfile, apiDockerfile]) assert.ok(dockerfile.includes(hash));
  }
}
for (const dockerfile of [webDockerfile, gatewayDockerfile, apiDockerfile]) {
  assert.match(dockerfile, /for package in musl musl-utils; do[\s\S]*?\/lib\/apk\/db\/installed\)" = 1\.2\.6-r3/u);
  assert.doesNotMatch(dockerfile, /musl(?:-utils)?[-=]1\.2\.6-r2/u);
}
assert.match(webApkUpdate, /musl=1\.2\.6-r3\s+\\\s+musl-utils=1\.2\.6-r3/u);
assert.match(webDockerfile, /apk add --no-network \/tmp\/diva-security\/\$arch\/musl-1\.2\.6-r3\.apk \/tmp\/diva-security\/\$arch\/musl-utils-1\.2\.6-r3\.apk/u);
for (const dockerfile of [gatewayDockerfile, apiDockerfile]) {
  assert.match(dockerfile, /"\$musl_sha {2}\/tmp\/musl\.apk" \| sha256sum -c -/u);
  assert.match(dockerfile, /"\$musl_utils_sha {2}\/tmp\/musl-utils\.apk" \| sha256sum -c -/u);
  assert.match(dockerfile, /apk add --no-network \/tmp\/musl\.apk \/tmp\/musl-utils\.apk/u);
}
for (const hash of [
  'd49d703392f1a6d2fe822db1b57e61735063077e1ad846d5f40d79fe507ec727',
  'ee9a8106067ead36b8930f5ccdb3e515574871ac8e07f88cc7bab7049effc945',
  'd7043c549029c98d438e9bc94213b006e5c88540eb58d1f5b0f0d1d56dbf9c98',
  'df4a9a4bb81a76af36779d2c5ef28ac5a1778670788bb4cd152def522904df8f',
]) {
  assert.ok(postgresDockerfile.includes(hash));
  assert.ok(postgresMigrateDockerfile.includes(hash));
}
assert.match(postgresDockerfile, /apk add --no-network \/tmp\/musl\.apk \/tmp\/musl-utils\.apk/u);
assert.match(postgresDockerfile, /for package in musl musl-utils; do[\s\S]*?\/lib\/apk\/db\/installed\)" = 1\.2\.5-r24/u);
assert.match(webApkUpdate, /brotli-libs=1\.2\.1-r0/u);
for (const [architecture, expectedHash] of [
  ['x86_64', '62a7e37e43bbfc1f8525a00ad2125fd5897135dc93b849733884cb78ffd8e26c'],
  ['aarch64', 'f802b9d5a329c216f02e73607cb8f662c434767e41686367ac0afcf6d0d45d64'],
]) {
  const apk = await readFile(new URL(`../vendor/alpine/v3.24/${architecture}/brotli-libs-1.2.1-r0.apk`, import.meta.url));
  assert.equal(createHash('sha256').update(apk).digest('hex'), expectedHash);
  assert.ok(webDockerfile.includes(`brotli_sha=${expectedHash}`));
}
assert.match(webDockerfile, /"\$brotli_sha[^\n]+brotli-libs-1\.2\.1-r0\.apk" \| sha256sum -c -/u);
for (const [architecture, expectedHash] of [
  ['x86_64', '40e6cc7d09ce1e69421c2b37e1da4e9afef486843f21c3a79339cd6d93c1c617'],
  ['aarch64', '1c67e25df3dd6b69d4dd1782428b98751d80ba4223167f4caac044d4d91d0666'],
]) {
  const apk = await readFile(new URL(`../vendor/alpine/v3.24/${architecture}/libxslt-1.1.43-r4.apk`, import.meta.url));
  assert.equal(createHash('sha256').update(apk).digest('hex'), expectedHash);
  assert.ok(webDockerfile.includes(`xslt_sha=${expectedHash}`));
}
assert.match(webApkUpdate, /libxslt=1\.1\.43-r4/u);
assert.match(webDockerfile, /"\$xslt_sha[^\n]+libxslt-1\.1\.43-r4\.apk" \| sha256sum -c -/u);
for (const [architecture, expectedHash] of [
  ['x86_64', 'b7d56295eab909875e724992b53ccc242fa792b40d682f303595f958a97b0224'],
  ['aarch64', '1b955e97abfb07f24a1d6d4b7699be8f4f55fc180fd1f8191408335c36bf603c'],
]) {
  const apk = await readFile(new URL(`../vendor/alpine/v3.24/${architecture}/libxml2-2.13.9-r5.apk`, import.meta.url));
  assert.equal(createHash('sha256').update(apk).digest('hex'), expectedHash);
  assert.ok(webDockerfile.includes(`xml_sha=${expectedHash}`));
}
assert.match(webApkUpdate, /libxml2=2.13.9-r5/u);
assert.match(webDockerfile, /"\$xml_sha[^\n]+libxml2-2.13.9-r5\.apk" \| sha256sum -c -/u);
assert.match(webDockerfile, /apk add --no-network [^\n]*libxml2-2.13.9-r5\.apk/u);
assert.match(apiDockerfile, /Microsoft\.AspNetCore\.App 10\.0\.15 /u);
assert.match(apiDockerfile, /Microsoft\.NETCore\.App 10\.0\.15 /u);
for (const [architecture, expectedHash] of [
  ['x86_64', 'e7e7408ea787ed06d00159b0ff1f9b65a63cf634f36d9e0fa7512ce2c489a503'],
  ['aarch64', '99144fe0b1bb9316a3bc30c38707996767806661f4a0456fcf4565ac92e79b0f'],
]) {
  const apk = await readFile(new URL(`../vendor/alpine/v3.24/${architecture}/libexpat-2.10.0-r0.apk`, import.meta.url));
  assert.equal(createHash('sha256').update(apk).digest('hex'), expectedHash);
  assert.ok(webDockerfile.includes(`expat_sha=${expectedHash}`));
}
// CVE-2026-85091: both pinned v3.24 bases ship zlib 1.3.2-r0.
for (const [architecture, expectedHash] of [
  ['x86_64', '63aeea03c15a2f9018f81805cfc8aa926bdf5cd68921f22149c2fbb5d0ee9f47'],
  ['aarch64', '1f77a542ac6634761b9fe38d8bdca19b154071dcfa25432e73f2bc8a0740a33f'],
]) {
  const apk = await readFile(new URL(`../vendor/alpine/v3.24/${architecture}/zlib-1.3.2-r1.apk`, import.meta.url));
  assert.equal(createHash('sha256').update(apk).digest('hex'), expectedHash);
  assert.ok(webDockerfile.includes(`zlib_sha=${expectedHash}`));
  assert.ok(gatewayDockerfile.includes(`zlib_sha=${expectedHash}`));
  const gatewayApk = await readFile(new URL(`../backend/api-gateway/vendor/${architecture}/zlib-1.3.2-r1.apk`, import.meta.url));
  assert.deepEqual(gatewayApk, apk, `Gateway and Web must use the same signed ${architecture} zlib APK`);
}
assert.match(webDockerfile, /"\$zlib_sha[^\n]+zlib-1\.3\.2-r1\.apk" \| sha256sum -c -/u);
assert.match(webDockerfile, /apk add --no-network [^\n]*"\/tmp\/diva-security\/\$arch\/zlib-1\.3\.2-r1\.apk"/u);
assert.match(webApkUpdate, /zlib=1\.3\.2-r1/u);
assert.match(gatewayDockerfile, /COPY vendor\/ \/tmp\/diva-security\//u);
assert.match(gatewayDockerfile, /cp "\/tmp\/diva-security\/\$arch\/zlib-1\.3\.2-r1\.apk" \/tmp\/zlib\.apk/u);
assert.match(gatewayDockerfile, /"\$zlib_sha {2}\/tmp\/zlib\.apk" \| sha256sum -c -/u);
assert.match(gatewayDockerfile, /apk add --no-network \/tmp\/pcre2\.apk \/tmp\/zlib\.apk/u);
assert.match(gatewayDockerfile, /test[^\n]*P:zlib[^\n]*= 1\.3\.2-r1/u);
for (const dockerfile of [webDockerfile, gatewayDockerfile]) {
  assert.doesNotMatch(dockerfile, /zlib[-=]1\.3\.2-r0/u);
}
for (const [architecture, curlHash, libcurlHash] of [
  ['x86_64', '531ae298451a4c1c44f563fc3b2eedc2c1d7e0a26a33bdfc0efe6faaff6a5942', '1f70ca404818805a6465b615bbfe84ef861488a963d7e630108ebd7fbaa51665'],
  ['aarch64', '3748c544ab475033cb028e415858b8a671ca7d43756e0149732c860588882ced', '64ae89f6e5d318ed5209778232191806ce49644ce9e09540b7d7830a5330d127'],
]) {
  for (const [name, hash] of [['curl', curlHash], ['libcurl', libcurlHash]]) {
    const apk = await readFile(new URL(`../vendor/alpine/v3.24/${architecture}/${name}-8.23.0-r0.apk`, import.meta.url));
    assert.equal(createHash('sha256').update(apk).digest('hex'), hash);
    assert.ok(webDockerfile.includes(`${name}_sha=${hash}`));
    assert.ok(webApkUpdate.includes(`${name}=8.23.0-r0`));
  }
}
assert.match(webApkUpdate, /libuuid=2\.42\.3-r1/u);
assert.match(webApkUpdate, /tiff=4\.7\.2-r0/u);
assert.match(webApkUpdate, /test[^\n]*P:tiff[^\n]*4\.7\.2-r0/u);
assert.doesNotMatch(webDockerfile, /--repository|\/edge\//u);
assert.doesNotMatch(webDockerfile, /--allow-untrusted|--force-broken-world/u);
assert.match(apiDockerfile, /apk add --no-cache[\s\S]*libcrypto3=3\.5\.10-r0[\s\S]*libssl3=3\.5\.10-r0/u);
assert.match(apiDockerfile, /test "\$\(dotnet --version\)" = "10\.0\.404"/u);
assert.match(apiDockerfile, /COPY \["VocadbRecommender\/VocadbRecommender\.csproj", "VocadbRecommender\/packages\.lock\.json"/u);
assert.match(apiDockerfile, /dotnet restore [^\n]* --locked-mode/u);
assert.doesNotMatch(gatewayDockerfile, /apk upgrade/u);
assert.match(gatewayDockerfile, /apk add --no-cache socat=1\.8\.1\.3-r0/u);
assert.doesNotMatch(gatewayDockerfile, /\bcurl\b/u);
for (const dockerfile of [gatewayDockerfile, webDockerfile]) {
  assert.match(dockerfile, /pcre2-10\.49-r0\.apk/u);
  assert.match(dockerfile, /sha256sum -c -/u);
  assert.match(dockerfile, /apk add --no-network \/tmp\/pcre2\.apk/u);
  assert.match(dockerfile, /x86_64\) package_sha=[a-f0-9]{64}/u);
  assert.match(dockerfile, /aarch64\) package_sha=[a-f0-9]{64}/u);
}
assert.match(compose, /wget -q -T 5 -O \/dev\/null http:\/\/127\.0\.0\.1:5000\/api\/ready/u);
assert.equal(
  (compose.match(/^\s*stop_grace_period:\s*30s\s*$/gmu) ?? []).length,
  3,
  'API, gateway, and Web must share the exact 30-second stop contract',
);
assert.equal(
  (deploy.match(/--health-cmd 'wget -q -T 5 -O \/dev\/null http:\/\/127\.0\.0\.1:5000\/api\/ready'/gu) ?? []).length,
  2,
);
assert.doesNotMatch(
  deploy,
  /--health-cmd 'curl [^']*http:\/\/127\.0\.0\.1:5000\/api\/ready'/u,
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
assert.match(apiProject, /<RestoreLockedMode>true<\/RestoreLockedMode>/u);
assert.match(apiTestsProject, /<RestorePackagesWithLockFile>true<\/RestorePackagesWithLockFile>/u);
assert.match(apiTestsProject, /<RestoreLockedMode>true<\/RestoreLockedMode>/u);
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
  schema,
  /CREATE INDEX IF NOT EXISTS song_discovery_eligible_song_idx\s+ON song_discovery_quality \(song_id\)\s+WHERE discovery_eligible;/,
);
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
assert.match(qdrantService, /ValidateRecommendationAliasTargets/);
assert.match(qdrantService, /RecommendationAliasGenerationMismatch/);
assert.match(qdrantService, /db\.ReadRecommendationPublicationGenerationUncachedAsync/);
assert.match(qdrantService, /RecommendationPublicationGenerationInvalid/);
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
assert.match(qdrantService, /ProbeReadCompatibilityAsync/);
assert.match(qdrantService, /ListCollectionsAsync\(cancellationToken\)/);
assert.match(qdrantService, /ListAliasesAsync\(cancellationToken\)/);
assert.match(qdrantService, /GetCollectionInfoAsync\(collection, cancellationToken\)/);
assert.match(qdrantService, /withoutPayloadFieldCount/i);
assert.match(qdrantService, /"named-audio"[\s\S]*"named-meta"[\s\S]*"hybrid-default"[\s\S]*"metadata-default"[\s\S]*"audio-default"/);
const audioOnlySearch = qdrantService.match(
  /public async Task<List<\(int SongId, double Score\)>> SearchAudioOnlyAsync[\s\S]*?public async Task<List<\(int SongId, double Score\)>> SearchMetadataSimilarAsync/,
)?.[0];
assert.ok(audioOnlySearch, 'audio-only Qdrant search contract was not found');
assert.match(audioOnlySearch, /collectionName: _opts\.CollectionAudio/);
assert.doesNotMatch(audioOnlySearch, /collectionName: _opts\.CollectionNamed/);
assert.doesNotMatch(audioOnlySearch, /vectorName: "audio"/);
assert.match(qdrantService, /CollectionUnavailable:/);
assert.match(serviceRegistration, /collection names must be non-empty and distinct/);
assert.match(serviceRegistration, /AddSingleton<RecommendationPublicationGuard>/);
assert.match(dbService, /recommendation_publication_generation/);
assert.match(dbService, /ReadRecommendationPublicationGenerationUncachedAsync/);
assert.match(dbService, /RecommendationPublicationGenerationCacheDuration[\s\S]*TimeSpan\.FromSeconds\(5\)/);
const audioHealthSelector = dbService.match(
  /public async Task<AudioFeatureHealth> CheckAudioFeatureHealthAsync[\s\S]*?public Task<SongSearchExecution> SearchSongsAsync/,
)?.[0];
assert.ok(audioHealthSelector, 'audio feature health selector contract was not found');
assert.match(audioHealthSelector, /AND " \+ AudioHealthActionablePvPredicateSql \+ @"/);
assert.match(
  dbService,
  /AudioHealthActionablePvPredicateSql = """[\s\S]*?p\.disabled = FALSE[\s\S]*?p\.pv_type IN \('Original', 'Reprint'\)[\s\S]*?p\.service IN \('Youtube', 'NicoNicoDouga'\)[\s\S]*?NULLIF\(BTRIM\(p\.pv_id\), ''\) IS NOT NULL[\s\S]*?""";/,
);
assert.match(dbService, /_publicationGenerationLock\.WaitAsync\(cancellationToken\)/);
assert.match(dbService, /ObserveRecommendationPublicationGenerationAsync/);
assert.match(dbService, /RecommendationCacheKey\(publicationGeneration, \$"song:\{id\}"\)/);
assert.match(dbService, /RecommendationCacheKey\(publicationGeneration, "markov_matrix"\)/);
assert.match(program, /UseMiddleware<RecommendationPublicationMiddleware>/);
assert.match(publicationMiddleware, /path\.StartsWithSegments\("\/api\/recommend"\)/);
assert.match(publicationMiddleware, /await using \(lease\)[\s\S]*await next\(context\)/);
assert.match(publicationMiddleware, /recommendation_publication_in_progress/);
assert.match(publicationMiddleware, /StatusCodes\.Status503ServiceUnavailable/);
assert.match(publicationGuard, /pg_advisory_lock_shared/);
assert.match(publicationGuard, /pg_advisory_unlock_shared/);
assert.match(publicationGuard, /recommendation_publication_in_progress/);
assert.match(publicationGuard, /ReadSnapshotAsync[\s\S]*ObserveRecommendationPublicationGenerationAsync|_observeGeneration/);
assert.match(compose, /max-size: "10m"/);
assert.match(compose, /max-file: "5"/);
assert.match(compose, /http:\/\/127\.0\.0\.1:5000\/api\/ready/);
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
assert.match(nginx, /location \^~ \/diva-player\/assets\//);
assert.match(nginx, /Cache-Control "public, max-age=31536000, immutable"/);
assert.match(nginx, /location = \/diva-player\/index\.html[\s\S]*Cache-Control "no-cache"/);
assert.match(staticHeaders, /\/assets\/\*[\s\S]*Cache-Control: public, max-age=31536000, immutable/);
assert.match(staticHeaders, /\/index\.html[\s\S]*Cache-Control: no-cache/);
assert.match(deploy, /disable server api_nodes\/\$slot/);
assert.match(deploy, /wait_slot_sessions "\$slot"/);
assert.match(deploy, /enable server api_nodes\/\$slot/);
assert.match(deploy, /create_managed_service_container "\$slot" "\$expected_config_hash"/);
assert.match(deploy, /docker-create-\$service-returned-invalid-container-id/);
assert.doesNotMatch(deploy, /--force-recreate "\$slot"/);
assert.match(deploy, /"\$GATEWAY_CANDIDATE_IMAGE" \\\s+-c -f \/usr\/local\/etc\/haproxy\/haproxy\.cfg/u);
assert.match(deploy, /GATEWAY_CONFIG_VALIDATION_CONTAINER="diva_gateway_config_validation_\$DEPLOYMENT_ID"/u);
assert.match(deploy, /create_gateway_config_validation_container\(\)/u);
assert.match(deploy, /settle_gateway_config_validation_start\(\)/u);
assert.match(deploy, /remove_gateway_config_validation_container\(\)/u);
assert.match(deploy, /"\$DOCKER_COMMAND" create[\s\S]*--network none --user haproxy --read-only[\s\S]*--env GATEWAY_PROXY_KEY=config-validation-only[\s\S]*"\$GATEWAY_CANDIDATE_IMAGE"/u);
assert.match(deploy, /"\$DOCKER_COMMAND" start[\s\\]*\n\s*"\$GATEWAY_CONFIG_VALIDATION_ID"/u);
assert.match(deploy, /"\$DOCKER_COMMAND" wait[\s\\]*\n\s*"\$GATEWAY_CONFIG_VALIDATION_ID"/u);
assert.match(deploy, /\{\{\.State\.Status\}\}/u);
assert.match(deploy, /\{\{\.State\.ExitCode\}\}/u);
assert.match(deploy, /\{\{\.State\.OOMKilled\}\}/u);
assert.match(deploy, /\{\{\.State\.Error\}\}/u);
assert.match(deploy, /gateway\.config_validation_observed_id/u);
assert.match(deploy, /wait_exact_container_absent/u);
assert.match(deploy, /post-wait-state-drift/u);
assert.doesNotMatch(deploy, /run --rm --no-deps api_gateway[\s\\\n]+haproxy -c/u);
assert.match(deploy, /API_A_ROLLBACK_IMAGE="diva-player-api:rollback-api-a"/);
assert.match(deploy, /GATEWAY_ROLLBACK_IMAGE="diva-player-api-gateway:rollback"/);
assert.match(deploy, /api_a\.old_image/);
assert.match(deploy, /migration\.rollback.*not-attempted-forward-only/);
assert.match(deploy, /validate_candidate_gateway/);
assert.match(deploy, /validate_candidate_api/);
assert.match(deploy, /api_a\.candidate/);
assert.match(deploy, /api_b\.candidate/);
assert.match(deploy, /validate_candidate_web/);
assert.match(deploy, /rollback_web/);
assert.match(deploy, /WEB_PREVIOUS_CONTAINER="diva_web_previous_\$DEPLOYMENT_ID"/);
assert.match(deploy, /API_CANDIDATE_IMAGE="diva-player-api:candidate-\$DEPLOYMENT_ID"/);
assert.match(deploy, /GATEWAY_CANDIDATE_IMAGE="diva-player-api-gateway:candidate-\$DEPLOYMENT_ID"/);
assert.match(deploy, /Candidate \$service API image changed during validation/);
assert.match(deploy, /Candidate \$service API config changed during validation/);
assert.match(deploy, /New gateway image\/config changed after readiness/);
assert.match(deploy, /query_container_id|container ls -a --no-trunc/);
assert.match(deploy, /rename "\$OLD_WEB_CONTAINER_ID" "\$WEB_CONTAINER"/);
assert.doesNotMatch(deploy, /WEB_ROLLBACK_IMAGE/);
assert.match(deploy, /container_compose_config_hash/);
assert.match(deploy, /gateway\.candidate_config_hash/);
assert.match(deploy, /rollback_updated_slots/);
assert.match(deploy, /DEPLOY_LOCK_DIR="\$STATE_ROOT\/deploy\.lock"/);
assert.match(deploy, /acquire_deploy_lock/);
assert.match(deploy, /STATEFUL_LOCK_DIR="\$STATE_ROOT\/stateful-hardening\.lock"/);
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
  /\[ "\$\{DIVA_DEPLOY_STATE_DIR\+x\}" = x \][\s\S]*\[ "\$\{DIVA_STATEFUL_STATE_DIR\+x\}" = x \][\s\S]*production deployment state-root overrides are forbidden/u,
);
assert.match(deploy, /production rolling deployment requires uid 0/u);
assert.match(
  deploy,
  /STATE_ROOT=\/var\/lib\/diva-player-deploy[\s\S]*DEPLOY_LOCK_DIR="\$STATE_ROOT\/deploy\.lock"[\s\S]*STATEFUL_RUNTIME_CONTRACT="\$STATE_ROOT\/stateful-runtime-contract"[\s\S]*API_BRIDGE_RECEIPT="\$STATE_ROOT\/api-bridge-receipt\.json"/u,
);
assert.match(
  deploy,
  /prepare_deployment_state_root\(\)[\s\S]*validate_trusted_system_directory \/var\/lib[\s\S]*\[ "\$\(\/usr\/bin\/stat -c '%u:%g' "\$STATE_ROOT"\)" = 0:0 \][\s\S]*\[ "\$mode" = 700 \]/u,
);
assert.match(deploy, /HEALTH_ATTEMPTS=\$\{DIVA_DEPLOY_HEALTH_ATTEMPTS:-180\}/);
assert.match(deploy, /Refusing to enable unhealthy \$slot/);
assert.match(deploy, /wait_operational_health http:\/\/127\.0\.0\.1:5000\/api\/health 30/);
assert.match(deploy, /stale-only-postgres-qdrant-ok/);
assert.match(deploy, /component\.get\("ok"\) is False/);
assert.match(deploy, /apply_gateway_image "\$OLD_GATEWAY_IMAGE" "\$NEW_GATEWAY_IMAGE"/);
assert.match(deploy, /--bootstrap-legacy-qdrant-bridge/u);
assert.match(deploy, /canonical API bridge receipt already exists; bootstrap is one-time/u);
const bridgeCommitStart = deploy.indexOf(
  'record_state "deployment.status" "verifying-pre-stateful-stateless-bridge"',
);
const normalCommitStart = deploy.indexOf(
  '# The new API/gateway/Web topology is fully verified.',
  bridgeCommitStart,
);
assert.ok(bridgeCommitStart > 0 && normalCommitStart > bridgeCommitStart);
const bridgeCommitBranch = deploy.slice(bridgeCommitStart, normalCommitStart);
assert.match(bridgeCommitBranch, /verify_bridge_stateful_contract/u);
assert.match(bridgeCommitBranch, /verify_all_rolling_candidate_scan_receipts/u);
assert.match(bridgeCommitBranch, /prepare_and_publish_bridge_receipt/u);
assert.match(bridgeCommitBranch, /exit 0/u);
assert.doesNotMatch(bridgeCommitBranch, /migrat(?:e|ion) container/iu);
const bridgeReceiptStart = deploy.indexOf('prepare_and_publish_bridge_receipt() {');
const bridgeReceiptEnd = deploy.indexOf('\nrelease_active_journal() {', bridgeReceiptStart);
assert.ok(bridgeReceiptStart > 0 && bridgeReceiptEnd > bridgeReceiptStart);
const bridgeReceiptFunction = deploy.slice(bridgeReceiptStart, bridgeReceiptEnd);
const backupBeforePreparation = bridgeReceiptFunction.indexOf('before-receipt-preparation');
const receiptProducerCall = bridgeReceiptFunction.indexOf('"$PYTHON_COMMAND" -I "$producer"');
const backupBeforePublication = bridgeReceiptFunction.indexOf(
  'before-receipt-publication',
  backupBeforePreparation + 1,
);
const receiptPublisherCall = bridgeReceiptFunction.indexOf(
  '"$PYTHON_COMMAND" -I "$publisher" publish',
);
assert.ok(
  backupBeforePreparation >= 0 && backupBeforePreparation < receiptProducerCall
    && receiptProducerCall < backupBeforePublication
    && backupBeforePublication < receiptPublisherCall,
  'fresh exact backup evidence must gate both bridge receipt preparation and publication',
);
assert.match(
  deploy,
  /\[ "\$computed_binding" = "\$expected_binding" \][\s\S]*\[ "\$computed_generation" = "\$expected_generation" \][\s\S]*before-receipt-publication/u,
);
assert.match(
  deploy,
  /verify_bridge_attester_source\(\)[\s\S]*\[ "\$current_metadata" = 644:1 \][\s\S]*expected_owner=0:0[\s\S]*\[ "\$snapshot_metadata" = "\$expected_owner:644:1" \][\s\S]*\[ "\$snapshot_sha" = "\$current_sha" \]/u,
);
assert.match(
  deploy,
  /\[ "\$\(stat -c '%a' "\$attestation_file"\)" = 600 \] \|\| return 1/u,
);
const statelessUpdateStart = deploy.lastIndexOf(
  'if [ "$GATEWAY_WAS_RUNNING" = "true" ]; then',
  bridgeCommitStart,
);
const statelessUpdateBranch = deploy.slice(statelessUpdateStart, bridgeCommitStart);
assert.match(statelessUpdateBranch, /update_slot api_a[\s\S]*update_slot api_b/u);
assert.match(statelessUpdateBranch, /apply_gateway_image[\s\S]*validate_candidate_web[\s\S]*replace_web/u);
assert.doesNotMatch(deploy, /commit_bridge_api_restart_policies/u);
assert.match(
  deploy,
  /production host\/Docker endpoint\/daemon platform is not trusted native linux\/aarch64/u,
);
assert.match(deploy, /COMPOSE_VERSION=5\.3\.1/u);
assert.match(
  deploy,
  /COMPOSE_BINARY_SHA256=aa611e811d0ea25897839c404bfb5bf93ce706dc51c500a4457890f5d0606a86/u,
);
assert.match(
  deploy,
  /COMPOSE_BINARY=\/usr\/libexec\/docker\/cli-plugins\/docker-compose[\s\S]*COMPOSE_COMMAND=\$COMPOSE_BINARY/u,
);
assert.match(
  deploy,
  /verify_reviewed_compose\(\)[\s\S]*\/usr\/local\/lib\/docker\/cli-plugins[\s\S]*\/usr\/local\/libexec\/docker\/cli-plugins[\s\S]*\/usr\/lib\/docker\/cli-plugins[\s\S]*entry_count[\s\S]*COMPOSE_BINARY_SHA256[\s\S]*02:00:b7:00[\s\S]*version --short[\s\S]*COMPOSE_VERSION/u,
);
assert.doesNotMatch(deploy, /"\$DOCKER_COMMAND" compose/u);
assert.ok(
  (deploy.match(/"\$COMPOSE_COMMAND" --env-file "\$PRIVATE_BACKEND_ENV_FILE"/gu) ?? [])
    .length >= 2,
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
assert.match(
  deploy,
  /run_bounded_docker_preflight_query context inspect[\s\S]*--format '\{\{\.Endpoints\.docker\.Host\}\}' default[\s\S]*\[ "\$context_endpoint" = "unix:\/\/\/var\/run\/docker\.sock" \]/u,
);
assert.match(deploy, /DOCKER_DEFAULT_PLATFORM/u);
assert.match(sbcBridgePublisher, /os\.link\(prepared, canonical, follow_symlinks=False\)/u);
assert.match(sbcBridgePublisher, /os\.unlink\(prepared\)/u);
assert.match(sbcBridgePublisher, /info\.st_nlink not in links/u);
assert.match(sbcBridgePublisher, /links=\{1\}/u);
assert.match(sbcBridgePublisher, /prepared_info\.st_dev, prepared_info\.st_ino/u);
assert.match(sbcBridgeProducer, /old Qdrant is not version 1\.9\.4/u);
assert.match(sbcBridgeProducer, /API A\/B semantics differ/u);
assert.match(sbcBridgeProducer, /linux\|arm64/u);
assert.match(qdrantDockerfile, /qdrant\/qdrant:v1\.19\.0-unprivileged@sha256:a0e04fe623cb064502cd869cefc1dc7ce359d8edd481063b5bd351c0a0a2c91e/);
assert.match(qdrantDockerfile, /FROM scratch AS audit-tools/);
// CVE-2026-140044: the calibrated audit runtime installs hash-pinned busybox r31 files.
for (const pin of [
  'busybox_sha=7e668f45921f4924b1501ecd4a80bdac49e82b091bb88f012c3066dcc9325429; binsh_sha=33c47576eb08bf356bf933648585b06adcb03007d276e8b6afdd163fd860d966',
  'busybox_sha=9bb7137e44588e72c42c8e2d013b940b0a6148fad06f17d1b22c5069ec689db4; binsh_sha=c2397c728822433cea79c986f68486147740b21ea7136da541b3dfc68829b9ea',
  '/main/$arch/busybox-1.37.0-r31.apk"',
  '/main/$arch/busybox-binsh-1.37.0-r31.apk"',
  'busybox=1.37.0-r31 busybox-binsh=1.37.0-r31 musl=1.2.5-r24 /tmp/diva-audit-busybox.apk \\\n      /tmp/diva-audit-busybox-binsh.apk /tmp/diva-audit-musl.apk;',
]) {
  assert.ok(qdrantDockerfile.includes(pin), `Qdrant audit stage must keep ${pin}`);
}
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
assert.match(qdrantDockerfile, /USER 1000:1000/);
assert.match(workflow, /docker volume create[\s\S]*diva-player-ci-qdrant-audit:current[\s\S]*--user 1000:1000[\s\S]*--read-only/);
assert.match(workflow, /\/collections\/diva_ci_smoke\/points\?wait=true/);
assert.match(workflow, /\/collections\/diva_ci_smoke\/points\/query/);
assert.match(workflow, /\/collections\/diva_ci_smoke\/snapshots\?wait=true/);
const qdrantImageSmokeStep = workflow.match(
  /      - name: Build deployable container images[\s\S]*?      - name: Install pinned Trivy scanner/u,
)?.[0] ?? '';
assert.match(
  qdrantImageSmokeStep,
  /resolve_qdrant_smoke_url\(\) \{[\s\S]*port_binding=\$\(docker port "\$qdrant_smoke_container" 6333\/tcp\)[\s\S]*\[\[ "\$port_binding" =~ \^127\\\.0\\\.0\\\.1:\(\[0-9\]\+\)\$ \]\][\s\S]*qdrant_smoke_url="http:\/\/127\.0\.0\.1:\$port"/u,
);
assert.equal(
  (qdrantImageSmokeStep.match(/^          resolve_qdrant_smoke_url$/gm) ?? []).length,
  2,
  'the dynamic Qdrant endpoint must be resolved after both container starts',
);
assert.equal(
  (qdrantImageSmokeStep.match(/docker port "\$qdrant_smoke_container" 6333\/tcp/g) ?? []).length,
  1,
  'dynamic port lookup must stay centralized in the endpoint helper',
);
const firstQdrantStart = qdrantImageSmokeStep.indexOf(
  'docker start "$qdrant_smoke_container"',
);
const firstQdrantEndpointResolution = qdrantImageSmokeStep.indexOf(
  'resolve_qdrant_smoke_url',
  firstQdrantStart,
);
const firstQdrantReadiness = qdrantImageSmokeStep.indexOf(
  '"$qdrant_smoke_url/readyz"',
  firstQdrantEndpointResolution,
);
const qdrantPersistenceStop = qdrantImageSmokeStep.indexOf(
  'docker stop --time 30 "$qdrant_smoke_container"',
  firstQdrantReadiness,
);
const secondQdrantStart = qdrantImageSmokeStep.indexOf(
  'docker start "$qdrant_smoke_container"',
  qdrantPersistenceStop,
);
const secondQdrantEndpointResolution = qdrantImageSmokeStep.indexOf(
  'resolve_qdrant_smoke_url',
  secondQdrantStart,
);
const secondQdrantReadiness = qdrantImageSmokeStep.indexOf(
  '"$qdrant_smoke_url/readyz"',
  secondQdrantEndpointResolution,
);
assert.ok(
  firstQdrantStart >= 0
    && firstQdrantEndpointResolution > firstQdrantStart
    && firstQdrantReadiness > firstQdrantEndpointResolution
    && qdrantPersistenceStop > firstQdrantReadiness
    && secondQdrantStart > qdrantPersistenceStop
    && secondQdrantEndpointResolution > secondQdrantStart
    && secondQdrantReadiness > secondQdrantEndpointResolution,
  'each Qdrant start must refresh its dynamic endpoint before readiness checks',
);
assert.match(workflow, /\.result\.points_count == 2/);
assert.match(statefulHardening, /DIVA_VERIFIED_POSTGRES_BACKUP_RUN_ID/);
assert.match(statefulHardening, /DIVA_VERIFIED_QDRANT_BACKUP_RUN_ID/);
assert.match(statefulHardening, /DIVA_VERIFIED_POSTGRES_BACKUP_STATUS_SHA256/);
assert.match(statefulHardening, /DIVA_VERIFIED_QDRANT_BACKUP_MANIFEST_SHA256/);
assert.match(statefulHardening, /DIVA_VERIFIED_BACKUP_PAYLOAD_ATTESTATION_SHA256/);
assert.match(statefulHardening, /payloadBytesRehashed/);
assert.match(statefulHardening, /diva_stateful_maintenance_login_roles/);
assert.match(statefulHardening, /ALTER ROLE %I NOLOGIN/);
assert.match(statefulHardening, /Qdrant collection is not green/);
assert.match(statefulHardening, /"pointsCount": points_count/);
assert.match(backupAttester, /os\.fstat\(descriptor\)/);
assert.match(backupAttester, /_reject_reparse_ancestors/);
assert.match(backupAttester, /payloadBytesRehashed/);
assert.match(backupAttester, /--postgres-root/);
assert.match(statefulHardening, /validate_backup_evidence postgres_disaster_backup/);
assert.match(statefulHardening, /manifest digest is not bound to status/);
assert.match(statefulHardening, /QDRANT_PREVIOUS_CONTAINER="diva_qdrant_previous_\$RUN_ID"/);
assert.match(statefulHardening, /POSTGRES_PREVIOUS_CONTAINER="diva_postgres_previous_\$RUN_ID"/);
assert.match(statefulHardening, /qdrant_fingerprint/);
assert.match(statefulHardening, /postgres_fingerprint/);
assert.match(statefulHardening, /verify_qdrant_runtime/);
assert.match(statefulHardening, /verify_postgres_runtime/);
assert.match(statefulHardening, /com\.diva\.qdrant\.dockerfile-sha256/);
assert.match(statefulHardening, /run_bounded_data_mutation/);
assert.match(statefulHardening, /QDRANT_AUDIT_TOOL_IMAGE="diva-player-qdrant-audit:candidate-\$RUN_ID"/);
assert.match(statefulHardening, /--audit-image-id "\$NEW_QDRANT_AUDIT_ID"/);
assert.match(statefulHardening, /trivy-0\.74\.0/);
assert.match(statefulHardening, /--scanners vuln/);
assert.match(
  statefulHardening,
  /if \[ "\$TEST_MODE" = "1" \]; then\s+case "\$architecture" in amd64\|arm64\) ;; \*\) return 1 ;; esac\s+else\s+\[ "\$architecture" = arm64 \] \|\| return 1\s+fi/u,
);
assert.match(
  statefulHardening,
  /qdrant-runtime:debian:amd64\|qdrant-runtime:debian:arm64\)\s+printf '%s\\n' 'os-pkgs:debian:7:7:1'/u,
);
assert.match(statefulHardening, /qdrant-rollback\|postgres-rollback\)\s*scan_exit_code=0/);
assert.match(statefulHardening, /\*\)\s*scan_exit_code=1\s*allow_findings=0/);
assert.match(statefulHardening, /--severity HIGH,CRITICAL --format json --list-all-pkgs \\\s*--exit-code "\$scan_exit_code"/);
assert.match(statefulHardening, /validate_trivy_scan_report/);
assert.match(statefulHardening, /wait_stateful_daemon_stable/);
assert.match(statefulHardening, /daemon\.reconciliation fail-stop-manual-intervention-required/);
assert.match(statefulHardening, /DAEMON_MUTATION_IN_FLIGHT=true/);
assert.match(statefulHardening, /backup evidence is stale/);
assert.match(statefulHardening, /merge-base --is-ancestor/);
assert.match(statefulHardening, /wait_container_mapping "\$QDRANT_CONTAINER" "\$NEW_QDRANT_CONTAINER_ID"/);
assert.match(statefulHardening, /rename "\$OLD_QDRANT_ID" "\$QDRANT_CONTAINER"/);
assert.match(statefulHardening, /rename "\$recovery_id" "\$POSTGRES_CONTAINER"/);
assert.match(statefulHardening, /QDRANT_ROLLBACK_IMAGE="diva-player-qdrant:rollback-\$RUN_ID"/u);
assert.match(statefulHardening, /verify_qdrant_rollback_assets/u);
assert.match(statefulHardening, /remove_verified_qdrant_previous_container_if_present/u);
assert.match(statefulHardening, /\[ "\$current" = "\$OLD_QDRANT_ID" \] \|\| return 1/u);
assert.match(statefulHardening, /qdrant\.rollback_retained/u);
assert.match(program, /MapHealthEndpoints\(\)/);
assert.match(program, /const string qdrantBridgeProbeTokenPath = "\/tmp\/\.diva-qdrant-bridge-probe-token"/u);
assert.match(program, /QdrantBridgeProbeTokenStore\.CleanupStaleClaim\(qdrantBridgeProbeTokenPath\)/u);
assert.match(program, /MapGet\("\/api\/internal\/qdrant-compatibility-token-status"/u);
assert.match(program, /MapDelete\("\/api\/internal\/qdrant-compatibility-token"/u);
assert.match(program, /MapGet\("\/api\/internal\/qdrant-compatibility-matrix"/u);
assert.match(program, /QdrantBridgeProbeTokenStore\.TryConsume\(qdrantBridgeProbeTokenPath, suppliedToken\)/u);
assert.doesNotMatch(program, /qdrant-compatibility-matrix[\s\S]{0,400}\.DisableRateLimiting\(\)/u);
assert.doesNotMatch(compose, /DIVA_QDRANT_BRIDGE_PROBE_TOKEN/u);
assert.match(qdrantBridgeTokenStore, /private static readonly object ConsumeGate = new\(\)/u);
assert.match(qdrantBridgeTokenStore, /File\.Move\(path, claimPath, overwrite: false\)/u);
assert.match(qdrantBridgeTokenStore, /File\.GetUnixFileMode\(path\) != UnixFileMode\.UserRead/u);
assert.match(qdrantBridgeTokenStore, /enforceUnixFileContract && !OperatingSystem\.IsLinux\(\)/u);
assert.match(qdrantBridgeTokenStore, /CleanupStaleClaim/u);
assert.match(qdrantBridgeTokenStore, /DeleteExactClaim/u);
assert.match(healthEndpoints, /MapGet\("\/api\/ready"/);
assert.match(healthEndpoints, /DisableRateLimiting\(\)/);
assert.match(healthEndpoints, /warmupSnapshot\.Failures\.Count == 0/);
assert.match(program, /isTrustedGatewayProxy/);
assert.match(program, /MaxRequestBodySize = 1 \* 1024 \* 1024/);
assert.match(program, /UseMiddleware<PublicIngressSecurityMiddleware>\(pagesProxyKey\)/);
assert.match(program, /UseMiddleware<ApiBulkheadMiddleware>\(\)/);
assert.ok(
  program.indexOf('app.UseRateLimiter();') < program.indexOf('app.UseMiddleware<ApiBulkheadMiddleware>();'),
  'client rate limiting must run before aggregate load shedding',
);
assert.match(bulkheadMiddleware, /DefaultAggregatePermitLimit = 6/);
assert.match(bulkheadMiddleware, /DefaultDatabaseConnectionReserve = 4/);
assert.match(bulkheadMiddleware, /postgres\.MaxPoolSize/);
assert.match(bulkheadMiddleware, /_aggregateExecution/);
assert.match(bulkheadMiddleware, /_databaseConnectionBudget\.EnterRequestScope\(\)/);
assert.match(databaseConnectionBudget, /ForegroundConnectionLimit/);
assert.match(databaseConnectionBudget, /RequiredConnectionReserve/);
assert.match(databaseConnectionBudget, /EnterReadinessScope/);
assert.match(databaseConnectionBudget, /EnterMaintenanceScope/);
assert.match(databaseConnectionBudget, /AcquireConnectionAsync/);
assert.match(databaseConnectionBudget, /connection\.StateChange \+= OnStateChange/);
assert.match(dbService, /_connectionBudget\.AcquireConnectionAsync\(cancellationToken\)/);
assert.match(bulkheadMiddleware, /StatusCodes\.Status503ServiceUnavailable/);
assert.match(bulkheadMiddleware, /error = "server_busy"/);
assert.match(bulkheadMiddleware, /QueueTimeoutMilliseconds/);
assert.match(bulkheadProbe, /probeBypass\('\/api\/ready', 'ready'\)/);
assert.match(bulkheadProbe, /probeBypass\('\/api\/health', 'ok'\)/);
assert.match(bulkheadProbe, /Promise\.all\(\[burst, probes\]\)/);
assert.match(ingressMiddleware, /CF-Connecting-IP/);
assert.match(ingressMiddleware, /CF-Ray/);
assert.match(ingressMiddleware, /X-Diva-Pages-Proxy-Key/);
assert.match(ingressMiddleware, /FixedTimeEquals/);
assert.match(ingressMiddleware, /StatusCodes\.Status403Forbidden/);
assert.match(serviceRegistration, /AddHostedService<ApiWarmupService>/);
assert.match(serviceRegistration, /AddSingleton<ApiMaintenanceExecutionGate>/);
assert.match(serviceRegistration, /AddHostedService<ApiReadinessProbeService>/);
assert.match(serviceRegistration, /AddSingleton<ApiOperationalHealthProbeState>/);
assert.match(serviceRegistration, /AddHostedService<ApiOperationalHealthProbeService>/);
assert.match(serviceRegistration, /AddHostedService<ApiRuntimeTelemetryService>/);
assert.match(readinessProbeService, /MaximumSnapshotAge = TimeSpan\.FromSeconds\(15\)/);
assert.match(readinessProbeService, /EnterReadinessScope\(\)/);
assert.match(operationalHealthProbeService, /EnterMaintenanceScope\(\)/);
assert.match(operationalHealthProbeService, /_maintenanceGate\.EnterAsync\(timeout\.Token\)/);
assert.match(warmup, /EnterMaintenanceScope\(\)/);
assert.match(warmup, /maintenanceGate\.EnterAsync\(cancellationToken\)/);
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
assert.match(namedTunnelRunner, /run --token-file "\$TOKEN_FILE"/);
assert.doesNotMatch(namedTunnelRunner, /(?:^|\s)--token(?:\s|$)/m);
assert.match(namedTunnelRunner, /stat -c '%u'/);
assert.match(namedTunnelRunner, /token_mode % 100/);
assert.match(namedTunnelUnit, /run-cloudflare-named-tunnel\.sh/);
assert.match(namedTunnelUnit, /UMask=0077/);
assert.match(tunnelAdmin, /verifyOriginProof/);
assert.match(tunnelAdmin, /TUNNEL_ORIGIN_PROOF_KEY/);
assert.match(tunnelAdmin, /'x-diva-pages-proxy-key': env\.PAGES_PROXY_KEY/);
assert.match(tunnelAdmin, /\/backend-api\/api\/ready/);
assert.doesNotMatch(tunnelAdmin, /\/backend-api\/api\/health/);
assert.doesNotMatch(quickTunnelSync, /PAGES_ORIGIN_PROOF_KEY|Authorization: Bearer/);
assert.match(quickTunnelSyncHelper, /PAGES_ORIGIN_PROOF_KEY/);
assert.match(quickTunnelSyncHelper, /hmac\.new/);
assert.doesNotMatch(quickTunnelSync, /origin updated: \$tunnel_url/);
assert.match(quickTunnelUnit, /SuccessExitStatus=143/);
assert.match(startDevSbc, /PagesApiBase = "https:\/\/diva-player\.pages\.dev\/backend-api"/);
assert.match(startDevSbc, /\$apiTarget = \$PagesApiBase\.TrimEnd\('\/'\)/);
assert.doesNotMatch(startDevSbc, /\$apiTarget = "\$cloudflareUrl\/backend-api"/);
assert.match(staticHeaders, /Content-Security-Policy: default-src 'self'/);
assert.match(staticHeaders, /frame-ancestors 'none'/);
assert.match(staticHeaders, /X-Frame-Options: DENY/);
assert.match(staticHeaders, /Permissions-Policy: camera=\(\)/);
assert.match(spaFallback, /content-security-policy/);
assert.match(spaFallback, /frame-ancestors 'none'/);
assert.match(warmup, /home-surge/);
assert.match(warmup, /home-weekly/);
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
assert.match(recommenderOptions, /SearchCacheSizeMiB \{ get; set; \} = 64/);
assert.match(recommenderOptions, /SearchCacheEntrySizeMiB \{ get; set; \} = 8/);
assert.match(recommenderOptions, /ObjectCacheSizeMiB \{ get; set; \} = 160/);
assert.match(recommenderOptions, /ObjectCacheEntrySizeMiB \{ get; set; \} = 16/);
assert.match(serviceRegistration, /AddSingleton<SearchResponseCache>/);
assert.match(serviceRegistration, /AddSingleton<RecommendationObjectCache>/);
assert.match(serviceRegistration, /SearchCacheEntrySizeMiB <= options\.SearchCacheSizeMiB/);
assert.match(serviceRegistration, /ObjectCacheEntrySizeMiB <= options\.ObjectCacheSizeMiB/);
assert.doesNotMatch(serviceRegistration, /AddMemoryCache/);
assert.match(searchRequest, /SHA256\.HashData\(canonicalJson\)/);
assert.match(searchRequest, /string\.IsNullOrWhiteSpace\(query\) \? null : query/);
assert.doesNotMatch(searchRequest, /\n            Query:.*(?:Trim|ToLower|Normalize)/);
assert.match(searchRequest, /normalizedInstrumentKeys is not null && instrumentMatchMode == "any"/);
assert.match(searchRequest, /normalizedTagIds is not null && tagMatchMode == "any"/);
assert.match(rankingRequest, /"pace" or "popular" => "pace"/);
assert.match(rankingRequest, /"surge" => 7/);
assert.match(rankingRequest, /Order\(StringComparer\.Ordinal\)/);
assert.match(searchResponseCache, /MinimumEntryChargeBytes = 4 \* 1024/);
assert.match(searchResponseCache, /SizeLimit = sizeLimitBytes/);
assert.match(searchResponseCache, /FreshLifetime = TimeSpan\.FromMinutes\(1\)/);
assert.match(searchResponseCache, /RankingFreshLifetime = TimeSpan\.FromMinutes\(5\)/);
assert.match(searchResponseCache, /StaleLifetime = TimeSpan\.FromHours\(6\)/);
assert.match(searchResponseCache, /RankingStaleLifetime = TimeSpan\.FromDays\(30\)/);
assert.match(searchResponseCache, /RefreshFailureBackoff = TimeSpan\.FromSeconds\(30\)/);
assert.match(searchResponseCache, /AbsoluteExpirationRelativeToNow = absoluteLifetime \?\? StaleLifetime/);
assert.match(searchResponseCache, /chargeBytes > _maxEntryBytes/);
assert.match(
  searchResponseCache,
  /chargeBytes > _maxEntryBytes\)[\s\S]*?flight\.TryPublish\(\(\) =>\s*\{\s*_cache\.Remove\(key\)/,
);
assert.match(searchResponseCache, /stale\.RefreshRetryAfterUtcTicks/);
assert.match(searchResponseCache, /LoadAfterCacheRecheckAsync/);
assert.match(searchResponseCache, /GetOrCreateRankingAsync/);
assert.match(searchResponseCache, /trending_cache_refresh_failed/);
assert.match(searchResponseCache, /sharedTask\.WaitAsync\(cancellationToken\)/);
assert.match(searchResponseCache, /ObserveColdLoadCompletionAsync/);
assert.match(searchResponseCache, /ObserveRankingColdLoadCompletionAsync/);
assert.match(recommendationObjectCache, /SizeLimit = sizeLimitBytes/);
assert.match(recommendationObjectCache, /MinimumEntryChargeBytes = 4 \* 1024/);
assert.match(dbService, /_searchCache\.GetOrCreateAsync/);
assert.match(dbService, /_searchCache\.GetOrCreateRankingAsync/);
assert.match(
  dbService,
  /cacheLoadCancellationToken\s*=>\s*ExecuteSongSearchAsync\(request, cacheLoadCancellationToken\)/,
);
assert.match(
  dbService,
  /cacheLoadCancellationToken\s*=>\s*ExecuteTrendingSongsJsonAsync\(request, cacheLoadCancellationToken\)/,
);
assert.doesNotMatch(dbService, /\bOpen(?:Async)?\(\)/);
assert.doesNotMatch(dbService, /\bExecute(?:Reader|Scalar|NonQuery)Async\(\)/);
assert.doesNotMatch(dbService, /\bReadAsync\(\)/);
assert.match(dbService, /RecommendationObjectCache _objectCache/);
assert.match(dbService, /platform_view_weight_profile/);
assert.match(dbService, /knowledge_map_catalog_v1/);
assert.match(dbService, /\$"song:\{id\}"/);
assert.match(dbService, /\$"metadata-relationship:\{seedSongId\}:\{normalizedLimit\}"/);
assert.match(dbService, /\$"diverse-fallback:\{seedSongId\}:\{normalizedLimit\}"/);
assert.match(dbService, /markov_matrix/);
assert.doesNotMatch(dbService, /_cache\.(?:TryGetValue|Set)/);
assert.match(dbService, /TimeSpan\.FromMinutes\(30\)/);
assert.match(dbService, /TimeSpan\.FromMinutes\(15\)/);
assert.match(dbService, /TimeSpan\.FromHours\(1\)/);
assert.doesNotMatch(dbService, /CachedSongSearch|song-search:v2|_searchRefreshes|CachedTrending|_trendingRefreshes|\bIMemoryCache\b/);
assert.doesNotMatch(program, /X-Diva-Ranking-Cache/);
assert.match(program, /!double\.IsFinite\(bpmFrom\.Value\)/);
assert.match(program, /!double\.IsFinite\(bpmTo\.Value\)/);
assert.match(apiTestsProject, /PackageReference Include="xunit"/);
assert.match(workflow, /dotnet test backend\/api\/VocadbRecommender\.Tests\/VocadbRecommender\.Tests\.csproj --configuration Release/);
assert.match(
  workflow,
  /  build:\n[\s\S]*?      - uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n        with:\n          fetch-depth: 2\n/u,
);
assert.match(workflow, /dotnet-version: '10\.0\.404'/u);
assert.match(workflow, /dotnet restore diva-player\.sln --locked-mode/u);
assert.match(workflow, /dotnet build backend\/api\/VocadbRecommender\/VocadbRecommender\.csproj --configuration Release --no-restore/u);
assert.match(workflow, /dotnet test backend\/api\/VocadbRecommender\.Tests\/VocadbRecommender\.Tests\.csproj --configuration Release --no-restore/u);
assert.match(workflow, /python -B scripts\/test-container-image-scan-validator\.py/u);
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
assert.match(workflow, /python -B scripts\/test-attest-disaster-backup-payloads\.py/u);
assert.match(workflow, /npm run test:sbc-trivy-installer/u);
assert.match(statefulHardening, /Docker daemon must be linux\/arm64/u);
assert.match(statefulHardening, /\[ "\$architecture" = arm64 \]/u);
assert.match(workflow, /npm run test:rolling-deployment/);
assert.match(workflow, /npm run test:runtime-health/);
assert.match(workflow, /actions\/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7\.1\.0/);
assert.doesNotMatch(workflow, /uses: actions\/[a-z-]+@v\d/);
assert.match(workflow, /npm audit --omit=dev --audit-level=high/);
assert.match(workflow, /package --vulnerable --include-transitive/);
assert.match(workflow, /python-version: '3\.10'/);
assert.match(workflow, /npm run test:runtime-health:python/);
assert.match(workflow, /npm run test:db-role-provisioning/);
assert.match(workflow, /0018_runtime_database_roles\.sql/);
assert.match(workflow, /test-database-role-contract\.sql/);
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
const runtimeRoleContract = databaseRoleContractStep.indexOf(
  'test-database-role-contract.sql',
);
assert.ok(
  secondRuntimeRoleReapply >= 0
    && runtimeRoleAclReconciliation > secondRuntimeRoleReapply
    && runtimeRoleContract > runtimeRoleAclReconciliation,
  'role reapplication must converge before the database role contract runs',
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
assert.match(runtimeRoleMigration, /CREATE ROLE diva_api_runtime/);
assert.match(runtimeRoleMigration, /GRANT INSERT, UPDATE ON TABLE[\s\S]*youtube_playlist_cache/);
assert.match(runtimeRoleMigration, /GRANT TRUNCATE ON TABLE public\.markov_transitions/);
assert.match(runtimeRoleMigration, /GRANT TEMPORARY ON DATABASE %I TO diva_pipeline_runtime/);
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
for (const endpointName of ['GetSongsByIdsAsync', 'GetExternalViewsAsync', 'GetViewHistoryAsync']) {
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
assert.match(markovService, /FilterAsync\([\s\S]*?CancellationToken cancellationToken\)/);
for (const playlistService of [youtubePlaylistService, nicoPlaylistService]) {
  assert.match(playlistService, /catch \(OperationCanceledException\) when \(cancellationToken\.IsCancellationRequested\)/);
  assert.match(playlistService, /!cancellationToken\.IsCancellationRequested[\s\S]*TaskCanceledException/);
}
assert.match(warmup, /cancellationToken: cancellationToken/);
assert.match(warmup, /catch \(OperationCanceledException\) when \(cancellationToken\.IsCancellationRequested\)/);
assert.match(warmup, /catch \(OperationCanceledException\) when \(stoppingToken\.IsCancellationRequested\)/);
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
const externalViewsQuery = dbService.match(
  /public async Task<Dictionary<int, ExternalViewCounts>> GetExternalViewCountsAsync\([\s\S]*?\n    }\n\n    public async Task<SongInfo\?>/,
)?.[0];
assert.ok(externalViewsQuery, 'lightweight external views query contract was not found');
assert.match(externalViewsQuery, /SELECT id, youtube_views, nico_views\s+FROM songs\s+WHERE id = ANY\(\$1\)/);
assert.match(externalViewsQuery, /OpenAsync\(cancellationToken\)/);
assert.match(externalViewsQuery, /ExecuteReaderAsync\(cancellationToken\)/);
assert.match(externalViewsQuery, /ReadAsync\(cancellationToken\)/);
const audioHealthQuery = dbService.match(
  /public async Task<AudioFeatureHealth> CheckAudioFeatureHealthAsync\([\s\S]*?\n    }\n\n    public Task<SongSearchExecution>/,
)?.[0];
assert.ok(audioHealthQuery, 'audio feature health query contract was not found');
assert.match(audioHealthQuery, /s\.original_version_id/);
assert.match(audioHealthQuery, /h\.original_version_id IS NOT NULL/);
assert.match(audioHealthQuery, /sa_orig\.song_id = h\.original_version_id/);
assert.doesNotMatch(audioHealthQuery, /raw_json/);
assert.match(warmup, /home-popular/);
assert.match(warmup, /home-weekly/);
assert.match(warmup, /home-pace/);
assert.match(warmup, /home-surge/);
assert.match(warmup, /home-recent/);
assert.match(warmup, /home-deep/);
assert.match(warmup, /PeriodicTimer\(RefreshInterval\)/);
assert.match(warmup, /forceRefresh: true/);
const rankingQueryStart = dbService.indexOf('private async Task<string> ExecuteTrendingSongsJsonAsync(');
const rankingQueryEnd = dbService.indexOf('public async Task<List<(int SongId, string Name, string ArtistString)>> GetSongsByProducerAsync(', rankingQueryStart);
assert.ok(rankingQueryStart >= 0 && rankingQueryEnd > rankingQueryStart, 'ranking query contract was not found');
const rankingQuery = dbService.slice(rankingQueryStart, rankingQueryEnd);
assert.match(rankingQuery, /history_observation_groups AS NOT MATERIALIZED/);
assert.equal((rankingQuery.match(/FROM history_observation_groups h/g) ?? []).length, 1);
assert.match(rankingQuery, /CASE WHEN h\.youtube_observed THEN h\.youtube_views END AS youtube_views/);
assert.match(rankingQuery, /CASE WHEN h\.nico_observed THEN h\.nico_views END AS nico_views/);
assert.match(rankingQuery, /history_filled AS NOT MATERIALIZED/);
assert.equal((rankingQuery.match(/FROM history_filled h/g) ?? []).length, 1);
assert.match(rankingQuery, /MAX\(h\.youtube_views\) OVER \(\s*PARTITION BY h\.song_id\s*ORDER BY h\.recorded_at, h\.observation_id/);
assert.match(rankingQuery, /MAX\(h\.nico_views\) OVER \(\s*PARTITION BY h\.song_id\s*ORDER BY h\.recorded_at, h\.observation_id/);
assert.match(rankingQuery, /latest AS \([\s\S]*?FROM history_windows h/);
assert.doesNotMatch(rankingQuery, /COALESCE\(h\.(?:youtube|nico)_views, 0\) AS (?:youtube|nico)_views/);
assert.doesNotMatch(rankingQuery, /NULLIF\(h\.(?:youtube|nico)_views, 0\)/);
assert.match(dbService, /history_windows AS MATERIALIZED/);
assert.match(dbService, /weekly_candidates AS/);
assert.match(dbService, /average_daily_growth DESC/);
assert.match(dbService, /publish_date BETWEEN CURRENT_DATE - interval '7 days' AND CURRENT_DATE/);
assert.match(dbService, /RANGE BETWEEN interval '10 days' PRECEDING AND interval '7 days' PRECEDING/);
assert.match(dbService, /baseline\.previous_observed_at IS NULL\s+THEN NULL::double precision/);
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
assert.match(modelGuardMigration, /NEW\.expected_revision < OLD\.expected_revision/);
assert.match(modelGuardMigration, /FOR SHARE/);
assert.match(modelGuardMigration, /REFERENCING NEW TABLE AS new_quality_rows/);
assert.match(modelGuardMigration, /FROM new_quality_rows/);
assert.doesNotMatch(modelGuardMigration, /current_setting|set_config/);
assert.match(modelGuardMigration, /RAISE EXCEPTION[\s\S]+model version % is not allowed/);
assert.match(modelGuardIntegration, /ROLLBACK;/);
assert.match(modelGuardIntegration, /outdated model insert was not rejected/);
assert.match(modelGuardIntegration, /outdated model upsert was not rejected/);
assert.match(modelGuardIntegration, /outdated model update was not rejected/);
assert.match(modelGuardIntegration, /model policy downgrade was not rejected/);
assert.match(healthEndpoints, /snapshot\.Postgres\.Ok[\s\S]*snapshot\.Qdrant\.Ok[\s\S]*snapshot\.DiscoveryQuality\.Ok/);
assert.match(dbService, /unexpected_model_version/);

console.log('PASS rolling deployment topology contract');
