// Runs release-sbc-web.sh with real git and stubbed gh, ssh and docker.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scripts = dirname(fileURLToPath(import.meta.url));
const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
const OLD = 'a'.repeat(64);
const NEW = 'b'.repeat(64);
const fixture = await mkdtemp(join(tmpdir(), 'diva web release-'));

const stubs = {
  sleep: '',
  flock: 'exit "${LOCK_EXIT:-0}"',
  curl: 'printf 200',
  // The last argument is the command line for the server.
  // LOST: the connection breaks after the first line of output.
  ssh: `echo ssh >> "$STATE/log"
if [[ -n \${LOST:-} && $1 != -n ]]; then exec > >(head -n 1) 2>&1; fi
HOME=$SERVER_HOME exec bash -c "\${@: -1}"`,
  gh: `echo "gh $*" >> "$STATE/log"
case "$1 $2" in
  'run list')
    case "$*" in
      *deploy.yml*"$NEXT"*) [[ -n \${CI_FAILED:-} ]] || echo 7 ;;
      *deploy.yml*) echo 7 ;;
      *) [[ -n \${NO_BUILD:-} ]] || echo 7 ;;
    esac ;;
  'api '*/pulls) echo pull-head ;;
  'api '*/pull-head) echo "\${PULL_TREE:-other}" ;;
  'workflow run') echo https://example.invalid/actions/runs/42 ;;
  'run download') cp "$STATE"/artifact/* "\${@: -1}" ;;
esac`,
  // Images are files named by ID that hold the revision; tags are files that hold an ID.
  docker: `echo "docker $*" >> "$STATE/log"
running=$(<"$STATE/running")
case "$*" in
  'inspect -f '*Labels*Health*) echo "$(<"$STATE/images/$running") \${OLD_HEALTH:-healthy}" ;;
  'inspect -f '*Labels*) cat "$STATE/images/$running" ;;
  'inspect -f '*Health*)
    health=healthy; [[ $running != ${NEW} ]] || health=\${NEW_HEALTH:-healthy}
    echo "sha256:$running $health" ;;
  'inspect -f '*) echo "sha256:$running" ;;
  load) cat > /dev/null; echo "Loaded image ID: sha256:${NEW}" ;;
  'image inspect -f '*Architecture*) echo "arm64 $(<"$STATE/images/\${5#sha256:}")" ;;
  'image inspect -f '*) echo "$(<"$STATE/times/\${5#*:}") $5" ;;
  'image ls '*) for tag in "$STATE"/tags/rollback-*; do echo "diva-player-web:\${tag##*/}"; done ;;
  'image rm '*) rm "$STATE/tags/\${3#*:}" ;;
  'tag '*) echo "\${2#sha256:}" > "$STATE/tags/\${3#*:}" ;;
  # Like the real one, it stops when it cannot write.
  'compose '*) echo Recreate >&2 || exit 1; cat "$STATE/tags/local" > "$STATE/running" ;;
  'ps '*)
    api=1; [[ $running != ${NEW} ]] || api=\${NEW_API:-1}
    printf '%s\\n' "vocadb_web $running" "vocadb_api_a $api" ;;
esac`,
};

function run(command, args, cwd, env = {}) {
  return spawnSync(command, args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env } });
}
function git(cwd, ...args) {
  const result = run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], cwd);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

const [origin, clone, home, bin] = ['origin', 'my clone', 'home', 'bin'].map(name => join(fixture, name));
const commits = {};
async function prepare() {
  for (const path of [join(origin, 'backend'), home, bin]) await mkdir(path, { recursive: true });
  git(origin, 'init', '-q', '-b', 'main');
  await writeFile(join(origin, 'backend/docker-compose.yml'), 'services: {}\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'old');
  commits.old = git(origin, 'rev-parse', 'HEAD');
  git(home, 'clone', '-q', origin, 'diva-player');
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'next');
  commits.next = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'checkout', '-q', '-b', 'side');
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'side');
  commits.side = git(origin, 'rev-parse', 'HEAD');
  git(fixture, 'clone', '-q', origin, clone);
  await cp(join(scripts, 'release-sbc-web.sh'), join(clone, 'scripts/release-sbc-web.sh'), { recursive: true });
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
}

let count = 0;
async function release({ env = {}, args = [], pick = 'next', corrupt = false } = {}) {
  const state = join(fixture, `state-${count++}`);
  for (const name of ['artifact', 'images', 'times', 'tags']) await mkdir(join(state, name), { recursive: true });
  const put = (name, text) => writeFile(join(state, name), text);
  await put('running', OLD);
  await put('tags/local', OLD);
  await put(`images/${OLD}`, commits.old);
  await put(`images/${NEW}`, commits.next);
  for (const day of [1, 2, 3, 4]) {
    await put(`tags/rollback-2026010${day}-1234567`, OLD);
    await put(`times/rollback-2026010${day}-1234567`, `2026-01-0${day} 00:00:00 +0000 UTC`);
  }
  await put('artifact/web-image.tar.gz', corrupt ? 'broken' : 'image');
  await put('artifact/manifest.json', JSON.stringify({
    sourceCommit: commits.next, sha256: { 'web-image.tar.gz': createHash('sha256').update('image').digest('hex') },
  }, null, 2));
  const result = run(bash, ['-c', 'PATH=$(cd "$1" && pwd):$PATH; shift; exec bash "$@"', '-', bin,
    'scripts/release-sbc-web.sh', ...args, commits[pick]], clone, {
    NEXT: commits.next, STATE: state.replaceAll('\\', '/'), SERVER_HOME: home.replaceAll('\\', '/'), ...env,
  });
  const read = async name => (await readFile(join(state, name), 'utf8')).trim();
  return {
    ...result, output: result.stdout + result.stderr, running: await read('running'), local: await read('tags/local'),
    rollbacks: (await readdir(join(state, 'tags'))).filter(name => name !== 'local').sort(),
    log: await read('log').catch(() => ''), read,
  };
}

const changes = /docker (?:load|tag|compose|image rm)/u;
try {
  await prepare();
  const good = await release();
  assert.equal(good.status, 0, good.output);
  assert.deepEqual([good.running, good.local], [NEW, NEW]);
  const made = good.rollbacks.at(-1);
  assert.match(made, new RegExp(`^rollback-\\d{8}-${commits.old.slice(0, 7)}$`, 'u'));
  assert.equal(await good.read(`tags/${made}`), OLD);
  assert.deepEqual(good.rollbacks.slice(0, -1), ['rollback-20260103-1234567', 'rollback-20260104-1234567']);

  const built = await release({
    env: { CI_FAILED: '1', PULL_TREE: git(origin, 'rev-parse', `${commits.next}^{tree}`), NO_BUILD: '1' },
  });
  assert.equal(built.status, 0, built.output);
  assert.match(built.log, new RegExp(`gh workflow run .*revision=${commits.next}\ngh run watch 42 `, 'u'));

  for (const [env, message] of [
    [{ NEW_HEALTH: 'unhealthy' }, /previous image runs again/u],
    [{ NEW_API: '2' }, /another container of the project changed[^]*previous image runs again/u],
    [{ NEW_HEALTH: 'unhealthy', LOST: '1' }, /^/u],
  ]) {
    const failed = await release({ env });
    assert.equal(failed.status, 1, failed.output);
    assert.match(failed.output, message);
    assert.deepEqual([failed.running, failed.local], [OLD, OLD], failed.output);
    assert.equal(failed.rollbacks.length, 5, 'a failed release must not remove images');
  }

  const side = await release({ pick: 'side' });
  assert.equal(side.status, 1, side.output);
  assert.match(side.output, /not on origin\/main/u);
  assert.equal(side.log, '');

  const again = await release({ pick: 'old' });
  assert.equal(again.status, 0, again.output);
  assert.match(again.output, /already running/u);
  assert.doesNotMatch(again.log, changes);

  for (const [options, message] of [
    [{ env: { CI_FAILED: '1' } }, /CI has not passed/u],
    [{ corrupt: true }, /does not match its manifest/u],
    [{ env: { LOCK_EXIT: '1' } }, /another Web release is running/u],
    [{ pick: 'old', env: { OLD_HEALTH: 'unhealthy' } }, /already running, but its state is 'unhealthy'/u],
  ]) {
    const refused = await release(options);
    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.output, message);
    assert.doesNotMatch(refused.log, changes);
  }

  const dry = await release({ args: ['--dry-run'] });
  assert.equal(dry.status, 0, dry.output);
  assert.match(dry.output, /would run on the server: docker compose .* up -d --no-deps --no-build web/u);
  assert.doesNotMatch(dry.log, changes);
  console.log('PASS Web release: switch, return to the previous image, refusals and dry run');
} finally {
  await rm(fixture, { recursive: true, force: true });
}
