// Prints a Markdown table of test coverage for the CI job summary.
//   node scripts/write-coverage-summary.mjs --vitest coverage/coverage-summary.json
//   node scripts/write-coverage-summary.mjs --cobertura <file> --package VocadbRecommender
// The numbers are reported, not enforced.
import { readFileSync } from 'node:fs';

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function percent(value) {
  return `${value.toFixed(1)}%`;
}

const rows = [];

const vitestPath = option('--vitest');
if (vitestPath) {
  const { total } = JSON.parse(readFileSync(vitestPath, 'utf8'));
  rows.push(['Frontend unit tests (src/)', total.lines, total.branches]);
}

const coberturaPath = option('--cobertura');
if (coberturaPath) {
  const packageName = option('--package');
  if (!packageName) throw new Error('--cobertura needs --package.');
  const xml = readFileSync(coberturaPath, 'utf8');
  const element = [...xml.matchAll(/<package\b[^>]*>/g)]
    .map(match => match[0])
    .find(tag => tag.includes(` name="${packageName}"`));
  if (!element) throw new Error(`Package ${packageName} is not in ${coberturaPath}.`);
  const attribute = name => {
    const value = element.match(new RegExp(`\\b${name}="([0-9.]+)"`))?.[1];
    if (value === undefined) throw new Error(`${name} is missing for ${packageName}.`);
    return Number(value) * 100;
  };
  const lines = { pct: attribute('line-rate') };
  const branches = { pct: attribute('branch-rate') };
  rows.push([`API tests (${packageName})`, lines, branches]);
}

if (rows.length === 0) throw new Error('Pass --vitest and/or --cobertura.');

console.log('| Coverage | Lines | Branches |');
console.log('|---|---|---|');
for (const [label, lines, branches] of rows) {
  const count = lines.total === undefined ? '' : ` (${lines.covered}/${lines.total})`;
  console.log(`| ${label} | ${percent(lines.pct)}${count} | ${percent(branches.pct)} |`);
}
