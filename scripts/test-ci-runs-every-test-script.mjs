// Every tracked scripts/test-* file must either run in CI or be listed below
// as a manual tool with the reason it cannot run there. A test that nothing
// runs rots without anyone noticing (TECH_DEBT 3-7).
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { basename } from 'node:path';

const MANUAL = new Map([
  ['scripts/test-api-availability.mjs', 'polls the /api/ready of a running API'],
  ['scripts/test-auto-search-e2e.mjs', 'drives the SBC Web on the LAN'],
  ['scripts/test-prepush.mjs', 'is the local pre-push runner itself'],
  ['scripts/test-ranking-history-projection.py', 'compares SQL against the production database'],
  ['scripts/test-rate-limit-contract.mjs', 'needs a running API (SBC_API_URL)'],
  ['scripts/test-recommendation-debug-e2e.mjs', 'needs the SBC Web (SBC_WEB_URL)'],
  ['scripts/test-sbc-e2e.mjs', 'needs the SBC Web (SBC_WEB_URL)'],
  ['scripts/test-sbc-integration.mjs', 'needs a running API (SBC_API_URL)'],
  ['scripts/test-sound-map-pilot-e2e.mjs', 'needs a locally exported sound-map pilot file'],
  ['scripts/test-trending-seeds.mjs', 'needs a running API (SBC_API_URL)'],
]);

const trackedFiles = execFileSync('git', ['ls-files', '-z', 'scripts', 'backend/database/tests'], { encoding: 'utf8' })
  .split('\0');
const tracked = trackedFiles.filter(path => /^scripts\/test-[^/]+\.(mjs|js|py|sh)$/.test(path));
// SQL tests run through psql, either in a workflow step or in a test script.
const sqlTests = trackedFiles.filter(path =>
  /^scripts\/test-[^/]+\.sql$/.test(path) || /^backend\/database\/tests\/[^/]+\.sql$/.test(path));
if (tracked.length < 50) throw new Error(`Expected at least 50 test scripts; found ${tracked.length}.`);

const workflows = readdirSync('.github/workflows')
  .filter(name => /\.ya?ml$/.test(name))
  .map(name => readFileSync(`.github/workflows/${name}`, 'utf8'))
  .join('\n');
const npmScripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
const ciNpmScripts = new Set([...workflows.matchAll(/npm run ([\w:.-]+)/g)].map(match => match[1]));

// deploy.yml runs every scripts/test-*.py in one loop, except the ones it
// names as manual.
const pythonLoop = /for test in scripts\/test-\*\.py; do/.test(workflows);
const pythonManual = new Set((workflows.match(/manual=' ([^']*) '/)?.[1] ?? '').split(/\s+/).filter(Boolean));

// A command line that runs the file, such as `node scripts/x.mjs`,
// `python -B scripts/x.py` or `bash scripts/x.sh`. A plain mention, such as a
// file list inside another test, does not count.
function invokes(text, path) {
  const file = basename(path).replace(/[.]/g, '\\.');
  return new RegExp(`\\b(?:node(?: --test)?|python3?(?: -B)?|bash|sh)\\s+(?:\\S*/)?scripts/${file}\\b`).test(text);
}

const ran = new Set();
for (const path of tracked) {
  if (invokes(workflows, path)
    || Object.entries(npmScripts).some(([name, command]) => ciNpmScripts.has(name) && invokes(command, path))
    || (pythonLoop && path.endsWith('.py') && !pythonManual.has(path))) {
    ran.add(path);
  }
}
// A test that a CI-run test calls also runs.
for (let changed = true; changed;) {
  changed = false;
  const sources = [...ran].map(path => readFileSync(path, 'utf8'));
  for (const path of tracked) {
    if (!ran.has(path) && sources.some(source => invokes(source, path))) {
      ran.add(path);
      changed = true;
    }
  }
}

function runsSql(text, path) {
  const file = basename(path).replace(/[.]/g, '\\.');
  return new RegExp(`\\bpsql\\b[^\\n]*\\s-f\\s+(?:\\S*/)?${file}\\b`).test(text);
}

const ciSources = [workflows, ...[...ran].map(path => readFileSync(path, 'utf8'))];
const problems = [];
for (const path of sqlTests) {
  if (!ciSources.some(source => runsSql(source, path))) problems.push(`${path} is not run by psql in CI.`);
}
for (const path of tracked) {
  if (!ran.has(path) && !MANUAL.has(path)) problems.push(`${path} runs nowhere in CI and is not listed as manual.`);
  if (ran.has(path) && MANUAL.has(path)) problems.push(`${path} runs in CI; remove it from the manual list.`);
}
for (const path of MANUAL.keys()) {
  if (!tracked.includes(path)) problems.push(`${path} is listed as manual but does not exist.`);
}
for (const path of pythonManual) {
  if (!MANUAL.has(path)) problems.push(`${path} is skipped by the Python loop in deploy.yml but not listed here.`);
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`PASS ${ran.size} test scripts and ${sqlTests.length} SQL tests run in CI; ${MANUAL.size} are manual tools.`);
