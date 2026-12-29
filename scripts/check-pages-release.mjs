// Checks of a website release, before and after it goes live:
//   node scripts/check-pages-release.mjs before --base-url <production> --github-output <file>
//   node scripts/check-pages-release.mjs verify --base-url <new page> --api up|down
// "before" finds out whether the present production still reaches the API. While the home server is
// off, "verify --api down" asks only that the new page and its files load. Otherwise a new page that
// does not reach the API is broken.
import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { runPublicPrimaryHealth } from './check-public-dr-health.mjs';

const TIMEOUT_MS = 15_000;

const health = baseUrl => runPublicPrimaryHealth({
  baseUrl, timeoutMs: TIMEOUT_MS, intervalMs: 5_000, allowDegradedData: true,
});

/** The page answers, but the way to the API ends in a timeout or a gateway error (500 is a bug on the way). */
export function apiUnreachable(report) {
  const latest = path => report.probes.find(probe => probe.round === 2 && probe.path === path);
  const ready = latest('/backend-api/api/ready');
  return latest('/').ok && !ready.ok && (ready.status === null || ready.status > 500);
}

export async function presentApi(baseUrl, { probe = health, retryDelayMs = 30_000 } = {}) {
  if (!apiUnreachable(await probe(baseUrl))) return 'up';
  await new Promise(resolve => setTimeout(resolve, retryDelayMs));
  return apiUnreachable(await probe(baseUrl)) ? 'down' : 'up';
}

/** Loads the page and every script and style it names. Returns the number of files. */
export async function checkPageFiles(baseUrl, fetchImpl = fetch) {
  const get = url => fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const page = await get(baseUrl);
  const html = await page.text();
  if (page.status !== 200) throw new Error(`${baseUrl} answered HTTP ${page.status}`);
  const files = new Set([...html.matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)="(\/[^/"][^"]*)"/g)].map(match => match[1]));
  if (![...files].some(file => file.endsWith('.js'))) throw new Error(`${baseUrl} names no script`);
  await Promise.all([...files].map(async file => {
    const response = await get(new URL(file, baseUrl));
    await response.arrayBuffer();
    // A missing file can also come back as the page itself.
    if (response.status !== 200 || response.headers.get('content-type')?.startsWith('text/html')) {
      throw new Error(`${file} did not load (HTTP ${response.status})`);
    }
  }));
  return files.size;
}

async function main([command, ...argv]) {
  const options = Object.fromEntries(argv.flatMap((name, index) => (index % 2 ? [] : [[name, argv[index + 1]]])));
  const baseUrl = new URL(options['--base-url']).origin;
  if (command === 'before' && options['--github-output']) {
    const api = await presentApi(baseUrl);
    await appendFile(options['--github-output'], `api=${api}\n`);
    console.log(api === 'up' ? 'The present production reaches the API, so the new one must too.'
      : '::warning::The present production does not reach the API. Only the new page and its files are checked.');
  } else if (command === 'verify' && options['--api'] === 'up') {
    const report = await health(baseUrl);
    console.log(JSON.stringify(report, null, 2));
    for (const warning of report.warnings) console.log(`::warning::${warning}`);
    if (!report.ok) process.exitCode = 1;
  } else if (command === 'verify' && options['--api'] === 'down') {
    console.log(`::warning::${baseUrl}: the page and ${await checkPageFiles(baseUrl)} files load. The API was not checked.`);
  } else {
    throw new Error('usage: before --base-url URL --github-output FILE | verify --base-url URL --api up|down');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`Release check failed: ${error.message}`);
    process.exitCode = 1;
  });
}
