// Settings that no running test would miss: a lost line here exposes a secret or a port,
// starts production on the wrong data, or brings back a failure that already happened.
// Do not add checks that only repeat how the source is written.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

const read = async path => (await readFile(new URL(`../${path}`, import.meta.url), 'utf8'))
  .replaceAll('\r\n', '\n');
const api = 'backend/api/VocadbRecommender';

// --- backend/docker-compose.yml ---
const compose = await read('backend/docker-compose.yml');
const servicesStart = compose.indexOf('\nservices:\n');
const servicesEnd = compose.indexOf('\nvolumes:\n');
assert.ok(servicesStart > 0 && servicesEnd > servicesStart);
const services = Object.fromEntries(
  compose.slice(servicesStart + '\nservices:\n'.length, servicesEnd)
    .split(/^(?= {2}[a-z_]+:$)/mu)
    .map(block => [block.match(/^ {2}([a-z_]+):$/mu)?.[1], block]),
);
assert.deepEqual(
  Object.keys(services).sort(),
  ['api_a', 'api_b', 'api_gateway', 'migrate', 'postgres', 'qdrant', 'web'],
  'Add a new service to the port and privilege checks below.',
);
const apiCommon = compose.slice(compose.indexOf('\nx-api-common:'), servicesStart);
for (const slot of ['api_a', 'api_b']) {
  assert.match(services[slot], /^ {4}<<: \*api-common$/mu);
  assert.doesNotMatch(services[slot], /^ {4}(?:cap_|security_opt|privileged|read_only|user|ports)/mu, slot);
}

// None of these has a default: with the .env line missing, Compose must stop instead of starting on
// the old rollback volumes or with a known password.
for (const name of [
  'DIVA_POSTGRES_VOLUME', 'DIVA_QDRANT_VOLUME',
  'DIVA_API_DB_USER', 'DIVA_API_DB_PASSWORD', 'DIVA_DB_ADMIN_PASSWORD', 'PAGES_PROXY_KEY',
]) {
  const uses = compose.match(new RegExp(`\\$\\{?${name}\\b[^}\\n]*`, 'gu')) ?? [];
  assert.ok(uses.length > 0, `${name} is not used`);
  for (const use of uses) assert.equal(use, `\${${name}:?${name} is required`);
}
assert.match(compose, /^ {2}postgres_data:\n {4}name: "\$\{DIVA_POSTGRES_VOLUME:/mu);
assert.match(compose, /^ {2}qdrant_data:\n {4}name: "\$\{DIVA_QDRANT_VOLUME:/mu);
assert.match(services.postgres, /^ {6}- postgres_data:\/var\/lib\/postgresql\/data$/mu);
assert.match(services.qdrant, /^ {6}- qdrant_data:\/qdrant\/storage$/mu);
assert.doesNotMatch(await read(`${api}/appsettings.json`), /Password=/iu);
assert.doesNotMatch(compose + await read('backend/.env.example'), /vocadb_secret/u);

const ports = block => {
  const [, , entries = ''] = block.match(/^( +)ports:(.*(?:\n\1 +.*)*)/mu) ?? [];
  return entries.split('\n').map(line => line.replace(/ #.*|^ *- |"/gu, '').trim()).filter(Boolean);
};
assert.deepEqual(
  Object.fromEntries(Object.entries({ ...services, apiCommon })
    .map(([name, block]) => [name, ports(block)])
    .filter(([, published]) => published.length > 0)),
  {
    // The databases listen on the server itself only.
    postgres: ['127.0.0.1:5432:5432'],
    qdrant: ['127.0.0.1:6333:6333', '127.0.0.1:6334:6334'],
    api_gateway: ['5000:5000'],
    web: ['8080:8080'],
  },
);
assert.doesNotMatch(compose, /^\s+(?:privileged|network_mode|pid|ipc):/mu);
assert.equal(compose.match(/^\s+cap_add:/gmu)?.length, 1, 'Only the PostgreSQL entrypoint gets capabilities back.');

for (const [name, block] of Object.entries({
  apiCommon, postgres: services.postgres, qdrant: services.qdrant, migrate: services.migrate,
  api_gateway: services.api_gateway, web: services.web,
})) {
  const indent = name === 'apiCommon' ? '  ' : '    ';
  assert.ok(block.includes(`\n${indent}cap_drop:\n${indent}  - ALL\n`), `${name} must drop all capabilities`);
  assert.ok(
    block.includes(`\n${indent}security_opt:\n${indent}  - no-new-privileges=true\n`),
    `${name} must not gain privileges`,
  );
  // PostgreSQL writes outside its data volume while it starts.
  if (name !== 'postgres') assert.ok(block.includes(`\n${indent}read_only: true\n`), `${name} must be read-only`);
}
// Only the stateful tools may replace these images; an ordinary deployment must not pull them.
for (const name of ['postgres', 'qdrant', 'migrate']) {
  assert.match(services[name], /^ {4}pull_policy: never$/mu, name);
}
// Migrations such as 0019 fail unless the owner of the tables runs them.
assert.match(services.migrate, /^ {6}PGUSER: "\$\{DIVA_DB_ADMIN_USER:-vocadb\}"$/mu);

// --- Visitor address: Pages -> nginx -> HAProxy -> API ---
const nginx = await read('nginx.conf');
const gateway = await read('backend/api-gateway/haproxy.cfg');
assert.match(
  nginx,
  /map \$http_x_diva_client_key \$diva_visitor_ip \{\s*default \$http_x_diva_client_key;\s*"" \$http_cf_connecting_ip;\s*\}/u,
  'The API must see each public visitor, not the one address Cloudflare Pages sends for everyone.',
);
assert.match(nginx, /location \/backend-api\/ \{[^}]*proxy_set_header CF-Connecting-IP \$diva_visitor_ip;/u);
assert.match(nginx, /location \/backend-api\/ \{[^}]*proxy_set_header X-Forwarded-For \$remote_addr;/u);
assert.doesNotMatch(gateway, /(?:del|set|replace)-header CF-Connecting-IP/iu);
// A forwarding header sent directly by a client is replaced before the gateway key vouches for it.
assert.match(gateway, /set-var\(txn\.client_ip\) src\n[^\n]*req\.hdr\(X-Forwarded-For\) if from_docker /u);
assert.match(gateway, /set-header X-Forwarded-For %\[var\(txn\.client_ip\)\]/u);
assert.match(
  gateway,
  /del-header X-Diva-Gateway-Proxy-Key\n[\s\S]*set-header X-Diva-Gateway-Proxy-Key "\$\{GATEWAY_PROXY_KEY\}"/u,
);
// Both API slots count requests on their own, so one visitor must stay on one slot.
assert.match(gateway, /set-var\(txn\.balance_key\) req\.hdr\(CF-Connecting-IP\)/u);
assert.match(gateway, /balance hdr\(X-Diva-Balance-Key\)/u);

// The HTML must be revalidated, or it keeps pointing at JavaScript files a release removed.
assert.match(nginx, /location = \/diva-player\/index\.html \{[^}]*Cache-Control "no-cache"/u);
assert.match(await read('public/_headers'), /^\/index\.html\n(?: {2}[^\n]*\n)* {2}Cache-Control: no-cache$/mu);

// A key on a command line is readable by every local process; only the helper reads it.
assert.doesNotMatch(await read('scripts/sync-quick-tunnel-to-cloudflare.sh'), /PAGES_ORIGIN_PROOF_KEY|Authorization: Bearer/u);

// --- Images ---
// The server builds these three with the classic builder and CI with BuildKit, so a flag only
// BuildKit reads passes CI and then fails on the server.
const qdrantDockerfile = await read('backend/qdrant/Dockerfile');
for (const [name, dockerfile] of Object.entries({
  'Dockerfile.pgvector': await read('backend/database/Dockerfile.pgvector'),
  'Dockerfile.migrate': await read('backend/database/Dockerfile.migrate'),
  'qdrant/Dockerfile': qdrantDockerfile,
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
// CI builds the Qdrant audit image for x86_64 only; the server needs the aarch64 value.
const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
for (const [architecture, busyboxSha256] of [
  ['x86_64', '887a9eb04bea7ae726cbd2dd27bdac610e1034b307b8d2921384d76cc4d84e88'],
  ['aarch64', '030b4a86a4cd5fb6769c816be4fb7ca87cc154bff55d1140e4b1e8029159f463'],
]) {
  const rendered = spawnSync(bash, ['backend/qdrant/audit-contract.sh', architecture, busyboxSha256], {
    cwd: new URL('..', import.meta.url), encoding: null, windowsHide: true,
  });
  assert.equal(rendered.status, 0, `audit contract helper failed for ${architecture}`);
  const digest = createHash('sha256').update(rendered.stdout).digest('hex');
  assert.ok(qdrantDockerfile.includes(`expected_contract=${digest} ;;`), `${architecture} audit contract differs`);
}

// --- API source: only what its own tests cannot see ---
// The middleware tests build their own pipeline, so they pass without these registrations.
// Requests without the Pages key are refused first, and one client's flood is counted before
// it can take the shared slots.
const program = await read(`${api}/Program.cs`);
const pipeline = [
  'app.UseMiddleware<PublicIngressSecurityMiddleware>(pagesProxyKey);',
  'app.UseRateLimiter();',
  'app.UseMiddleware<ApiBulkheadMiddleware>();',
  'app.UseMiddleware<RecommendationPublicationMiddleware>();',
].map(line => program.indexOf(line));
assert.ok(pipeline[0] > 0, 'the Pages key check must be registered');
assert.deepEqual(pipeline, [...pipeline].sort((left, right) => left - right));

// PostgreSQL wrote the 21-day view history to disk twice before these planner hints.
const serviceNames = (await readdir(new URL(`../${api}/Services/`, import.meta.url)))
  .filter(name => /^DbService(?:\.[A-Za-z]+)?\.cs$/u.test(name));
const dbService = (await Promise.all(serviceNames.map(name => read(`${api}/Services/${name}`)))).join('\n');
for (const step of ['history_observation_groups', 'history_filled']) {
  assert.match(dbService, new RegExp(`\\b${step} AS NOT MATERIALIZED`, 'u'));
}

// RestoreLockedMode in a project file stops Dependabot from updating the lock files.
for (const project of [`${api}/VocadbRecommender.csproj`, `${api}.Tests/VocadbRecommender.Tests.csproj`]) {
  assert.doesNotMatch(await read(project), /<RestoreLockedMode>/u, project);
}

console.log('PASS deployment safety settings');
