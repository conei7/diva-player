// The browser security headers (CSP and friends) are served from four places:
// Cloudflare Pages (public/_headers for assets, functions/[[path]].js for the
// app shell) and nginx on the SBC and the DR standby. scripts/
// browser-security-headers.json is the one place to change them; this writes
// that into each file, or with --check reports any file that differs.
//
//   node scripts/sync-browser-security-headers.mjs          # write
//   node scripts/sync-browser-security-headers.mjs --check  # CI
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);

export function readHeaders() {
  return JSON.parse(readFileSync(new URL('scripts/browser-security-headers.json', root), 'utf8'));
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function replaceEach(text, pattern, render, expected, label) {
  let count = 0;
  const result = text.replace(pattern, (...match) => {
    count += 1;
    return render(...match);
  });
  if (count !== expected) throw new Error(`${label}: expected ${expected}, found ${count}`);
  return result;
}

// Where each file keeps the headers, and how many times. nginx repeats them in
// every location that sets its own add_header, because add_header does not
// inherit into such a location.
export const TARGETS = [
  {
    path: 'public/_headers',
    render(text, headers) {
      return Object.entries(headers).reduce((current, [name, value]) => replaceEach(
        current,
        new RegExp(`^(  ${escapeRegExp(name)}: )[^\\r\\n]*`, 'gm'),
        (_, prefix) => prefix + value,
        1,
        `public/_headers ${name}`,
      ), text);
    },
  },
  {
    path: 'functions/[[path]].js',
    render(text, headers) {
      return Object.entries(headers).reduce((current, [name, value]) => {
        const quoted = value.includes("'") ? JSON.stringify(value) : `'${value}'`;
        return replaceEach(
          current,
          new RegExp(`^(  '${escapeRegExp(name.toLowerCase())}': )[^\\r\\n]*,`, 'gm'),
          (_, prefix) => `${prefix}${quoted},`,
          1,
          `functions/[[path]].js ${name}`,
        );
      }, text);
    },
  },
  ...['nginx.conf', 'nginx.dr-standby.conf'].map(path => ({
    path,
    render(text, headers) {
      return Object.entries(headers).reduce((current, [name, value]) => replaceEach(
        current,
        new RegExp(`(add_header ${escapeRegExp(name)} ")[^"\\r\\n]*(" always;)`, 'g'),
        (_, prefix, suffix) => prefix + value + suffix,
        4,
        `${path} ${name}`,
      ), text);
    },
  })),
];

export function differingTargets(headers = readHeaders(), read = path => readFileSync(new URL(path, root), 'utf8')) {
  return TARGETS
    .map(target => ({ target, text: read(target.path) }))
    .filter(({ target, text }) => target.render(text, headers) !== text)
    .map(({ target }) => target.path);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const headers = readHeaders();
  if (process.argv.includes('--check')) {
    const differing = differingTargets(headers);
    if (differing.length > 0) {
      console.error(`Browser security headers differ from scripts/browser-security-headers.json in: ${differing.join(', ')}`);
      console.error('Run node scripts/sync-browser-security-headers.mjs and commit the result.');
      process.exit(1);
    }
    console.log(`Browser security headers match in ${TARGETS.length} files.`);
  } else {
    for (const target of TARGETS) {
      const url = new URL(target.path, root);
      const text = readFileSync(url, 'utf8');
      const rendered = target.render(text, headers);
      if (rendered !== text) {
        writeFileSync(url, rendered);
        console.log(`Updated ${target.path}`);
      }
    }
  }
}
