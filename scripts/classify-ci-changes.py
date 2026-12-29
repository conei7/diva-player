#!/usr/bin/env python3
"""Choose CI work from the complete push or pull request diff; uncertainty always runs all checks.

Two rules stay whatever else changes: files that no successful run has tested get the full tests
before a release, and an image that goes live is scanned where it is built.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess


WEB_FILES = {'index.html', 'vite.config.ts', 'tsconfig.json', 'tsconfig.app.json',
             'tsconfig.node.json', 'eslint.config.js', 'vitest.config.ts'}
# What the browser tests themselves use, besides scripts/test-*-e2e.mjs.
WEB_TEST_FILES = {
    'scripts/' + name for name in (
        'test-performance-budget.mjs', 'test-e2e-offline-browser.mjs', 'e2e-offline-browser.mjs',
        'pin-app-language.mjs', 'saved-library-fixture.mjs',
    )
}
# The release itself runs this one against the published page.
RELEASE_TEST = 'scripts/test-pages-nico-e2e.mjs'
# Files that decide which third-party code ends up in an image or in the page.
DEPENDENCY = re.compile(
    r'(^|/)(Dockerfile[^/]*|vendor/.+|package\.json|[^/]*lock\.json|global\.json|nuget\.config'
    r'|[^/]+\.(csproj|sln|props|targets))$', re.IGNORECASE)
# Files of one side that a test of the other side reads.
SHARED_FILES = {
    'backend/api/VocadbRecommender/Services/ApiWarmupService.cs',  # homeFeedModel.test.ts
    'public/startup.js',  # ApiWarmupServiceTests.cs
    'src/components/home/homeFeedModel.ts',  # ApiWarmupServiceTests.cs
    'public/_headers',  # test-deployment-topology.mjs
}
OPERATIONS = ('scripts/', '.github/', 'backend/database/')
OPERATIONS_FILES = {'backend/docker-compose.yml', 'backend/api-gateway/haproxy.cfg', 'nginx.conf'}

# What each kind of change needs: web = web checks and browser tests, runtime = API and database
# tests, operations = deploy script tests and all images, dependencies = known vulnerabilities
# block, release = publish the page. 'operations' runs every test; only 'full' also stops on a new
# CVE, which would otherwise hold up changes that have nothing to do with it.
NEEDS = {
    'docs': set(),
    'tests': {'web'},
    'web': {'web', 'release'},
    'api': {'runtime'},
    'operations': {'web', 'runtime', 'operations', 'release'},
    'full': {'web', 'runtime', 'operations', 'dependencies', 'release'},
}


def kind(path):
    # Git paths are POSIX relative paths, including on Windows.
    if not path or path.startswith('/') or '\\' in path or any(
            part in ('', '.', '..') for part in path.split('/')):
        return 'full'
    if re.fullmatch(r'[^/]+\.md|\.(github|agents)/.+\.md|docs/.+\.(md|png|svg|jpg)', path):
        return 'docs'
    if path in SHARED_FILES:
        return 'operations'
    if path in WEB_TEST_FILES or re.fullmatch(r'src/.+\.test\.[cm]?[jt]sx?', path) or (
            path != RELEASE_TEST and re.fullmatch(r'scripts/test-[^/]+-e2e\.mjs', path)):
        return 'tests'
    if path.startswith(('src/', 'public/', 'functions/')) or path in WEB_FILES:
        return 'web'
    if DEPENDENCY.search(path):
        return 'full'
    if path == 'scripts/test-deployment-topology.mjs' or re.fullmatch(
            r'backend/api/.+\.cs|backend/api/[^/]+/appsettings\.json|backend/api/[^/]+\.Tests/Fixtures/.+', path):
        return 'api'
    if path.startswith(OPERATIONS) or path in OPERATIONS_FILES:
        return 'operations'
    return 'full'


def classify(paths):
    """Name the kinds of a change, such as 'web' or 'web+api'."""
    kinds = {kind(path) for path in paths} or {'full'}
    for everything in ('full', 'operations'):
        if everything in kinds:
            return everything
    return '+'.join(name for name in ('web', 'tests', 'api') if name in kinds) or 'docs'


def every_test(paths):
    """Fewer tests are enough only on top of files that passed."""
    return 'full' if classify(paths) == 'full' else 'operations'


def git(repository, *args):
    return subprocess.check_output(['git', '-C', str(repository), *args], stderr=subprocess.PIPE)


def ci_passed(commit):
    """Whether GitHub Actions reported a successful 'CI result' for this commit."""
    try:
        count = subprocess.check_output(
            ['gh', 'api', f"repos/{os.environ['GITHUB_REPOSITORY']}/commits/{commit}/check-runs"
             '?check_name=CI%20result&filter=all&per_page=100', '--jq',
             '[.check_runs[] | select(.name == "CI result" and .app.slug == "github-actions"'
             ' and .conclusion == "success")] | length'],
            stderr=subprocess.PIPE, timeout=60)
        return int(count) > 0
    except (subprocess.SubprocessError, OSError, KeyError, ValueError):
        return False


def tree_tested(repository, commit):
    """Whether a successful run tested exactly these files, for the commit or its merged pull request."""
    if ci_passed(commit):
        return True
    try:
        parents = git(repository, 'rev-list', '--parents', '-n', '1', commit).decode().split()[1:]
        if len(parents) != 2:
            return False
        base, head = parents
        # A pull request run tests the merge of base and head. That is the head itself only when the
        # head already contains the base.
        git(repository, 'merge-base', '--is-ancestor', base, head)
        trees = git(repository, 'rev-parse', f'{commit}^{{tree}}', f'{head}^{{tree}}').decode().split()
    except (subprocess.CalledProcessError, UnicodeError, OSError):
        return False
    return trees[0] == trees[1] and ci_passed(head)


def inspect_push(repository, event_name, event, expected_head):
    if event_name in ('workflow_dispatch', 'schedule'):
        return 'operations', 'manual or weekly run'
    if event_name != 'push':
        return 'full', 'unexpected event'
    before, after = event.get('before', ''), event.get('after', '')
    if (not all(isinstance(value, str) and re.fullmatch('[0-9a-f]{40}', value)
                and value != '0' * 40 for value in (before, after))
            or after != expected_head):
        return 'full', 'missing or mismatched push boundary'
    try:
        if git(repository, 'rev-parse', 'HEAD').decode().strip() != after:
            return 'full', 'checkout does not match push head'
        # Do not narrow forced/divergent histories. Include every commit of a normal push.
        git(repository, 'merge-base', '--is-ancestor', before, after)
        paths = changed_paths(repository, before, after)
        # This also covers a commit before whose run was dropped from the queue.
        if not ci_passed(before):
            return every_test(paths), 'the previous main commit has no successful CI result'
        return classify(paths), f'{len(paths)} changed paths in complete push diff'
    except (subprocess.CalledProcessError, UnicodeError, OSError):
        return 'full', 'cannot establish complete push diff'


def changed_paths(repository, base, head):
    changed = git(repository, 'diff', '--name-only', '--no-renames', '-z', base, head, '--')
    paths = changed.decode('utf-8', errors='strict').split('\0')
    if paths[-1] == '':
        paths.pop()
    return paths


def inspect_pull_request(repository, event, expected_head):
    """Scope a pull request by what its test merge commit adds to the current base."""
    pull = event.get('pull_request')
    head = pull.get('head') if isinstance(pull, dict) else None
    head_sha = head.get('sha') if isinstance(head, dict) else None
    if not all(isinstance(value, str) and re.fullmatch('[0-9a-f]{40}', value)
               for value in (head_sha, expected_head)):
        return 'full', 'missing pull request head or merge commit'
    try:
        if git(repository, 'rev-parse', 'HEAD').decode().strip() != expected_head:
            return 'full', 'checkout does not match pull request merge commit'
        # GitHub tests refs/pull/N/merge: parent 1 is the base tip, parent 2 the PR head.
        commits = git(repository, 'rev-list', '--parents', '-n', '1', expected_head).decode().split()
        if len(commits) != 3 or commits[2] != head_sha:
            return 'full', 'merge commit does not join the base and the pull request head'
        paths = changed_paths(repository, commits[1], expected_head)
        if not tree_tested(repository, commits[1]):
            return every_test(paths), 'the base has no successful CI result'
        return classify(paths), f'{len(paths)} changed paths in pull request merge diff'
    except (subprocess.CalledProcessError, UnicodeError, OSError):
        return 'full', 'cannot establish pull request merge diff'


def inspect_event(repository, event_name, event, expected_head):
    if event_name == 'pull_request':
        return inspect_pull_request(repository, event, expected_head)
    return inspect_push(repository, event_name, event, expected_head)


def plan(repository, event_name, event, expected_head):
    """Return the workflow outputs and the reason for them."""
    mode, reason = inspect_event(repository, event_name, event, expected_head)
    needs = set().union(*(NEEDS[name] for name in mode.split('+')))
    if event_name == 'push' and tree_tested(repository, expected_head):
        needs &= {'release'}
        reason += '; a successful run already tested these files'
    return outputs(mode, needs), reason


def outputs(mode, needs):
    flags = {name: name in needs for name in ('web', 'runtime', 'operations', 'dependencies', 'release')}
    flags['build'] = flags['web'] or flags['release']
    return {'mode': mode, **{name: str(value).lower() for name, value in flags.items()}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repository', type=Path, default=Path('.'))
    parser.add_argument('--event-path', type=Path, default=os.environ.get('GITHUB_EVENT_PATH'))
    parser.add_argument('--github-output', type=Path, default=os.environ.get('GITHUB_OUTPUT'))
    args = parser.parse_args()
    try:
        event = json.loads(args.event_path.read_text(encoding='utf-8')) if args.event_path else {}
        if not isinstance(event, dict):
            raise ValueError('event is not an object')
        result, reason = plan(args.repository, os.environ.get('GITHUB_EVENT_NAME'),
                              event, os.environ.get('GITHUB_SHA'))
    except (OSError, ValueError, TypeError):
        result, reason = outputs('full', NEEDS['full']), 'event unavailable or invalid'
    if args.github_output:
        with args.github_output.open('a', encoding='utf-8') as output:
            for key, value in result.items():
                output.write(f'{key}={value}\n')
    print(json.dumps({**result, 'reason': reason}))


if __name__ == '__main__':
    main()
