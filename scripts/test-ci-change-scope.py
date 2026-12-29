#!/usr/bin/env python3
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import textwrap
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('ci_scope', ROOT / 'scripts/classify-ci-changes.py')
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)


def outputs(*needed, mode):
    names = ('build', 'web', 'runtime', 'operations', 'dependencies', 'release')
    return {'mode': mode, **{name: str(name in needed).lower() for name in names}}


class ScopeTests(unittest.TestCase):
    def assert_kind(self, kind, *paths):
        for path in paths:
            with self.subTest(path=path):
                self.assertEqual(scope.classify([path]), kind)
                self.assertEqual(scope.classify([path, 'README.md']), kind)

    def test_kind_of_each_file(self):
        self.assert_kind('docs', 'AGENTS.md', '.github/pull_request_template.md', '.agents/AGENTS.md',
                         'docs/guide.md', 'docs/screen.png')
        self.assert_kind('tests', *scope.WEB_TEST_FILES, 'scripts/test-user-journey-e2e.mjs',
                         'scripts/test-new-page-e2e.mjs', 'src/stores/playerStore.test.ts', 'src/component.test.tsx')
        self.assert_kind('web', 'src/pages/WatchPage.tsx', 'src/index.css', 'src/help.md', 'public/icon.svg',
                         'functions/backend-api/[[path]].ts', *scope.WEB_FILES)
        self.assert_kind('api', 'backend/api/VocadbRecommender/Program.cs',
                         'backend/api/VocadbRecommender/appsettings.json',
                         'backend/api/VocadbRecommender.Tests/ApiTests.cs',
                         'backend/api/VocadbRecommender.Tests/Fixtures/map.json', 'scripts/test-deployment-topology.mjs')
        self.assert_kind('operations', '.github/workflows/deploy.yml', 'scripts/classify-ci-changes.py',
                         'scripts/test-rolling-deployment.mjs', 'scripts/test-pages-nico-e2e.mjs',
                         'backend/database/migrations/001.sql', 'backend/docker-compose.yml', *scope.SHARED_FILES)
        self.assert_kind('full', 'package.json', 'package-lock.json', 'Dockerfile.web', '.dockerignore',
                         'vendor/alpine/a.apk', 'vendor/README.md', 'NuGet.Config', 'new-build-input',
                         'backend/api/Dockerfile', 'backend/api/VocadbRecommender/VocadbRecommender.csproj',
                         'backend/api/VocadbRecommender/packages.lock.json', 'backend/api/new.txt',
                         'backend/api/vendor/a.cs', 'backend/database/Dockerfile.migrate',
                         'backend/qdrant/Dockerfile', 'alpine-packages.lock.json', 'docs/tool.py',
                         '', '../src/x.ts', '/src/x.ts', 'src\\x.ts', 'src//x.ts')
        self.assertEqual(scope.classify([]), 'full')

    def test_files_read_by_a_test_of_the_other_side_run_every_test(self):
        def named(paths, pattern):
            return {match.replace('", "', '/') for path in paths
                    for match in re.findall(pattern, path.read_text(encoding='utf-8'))}
        shared = named(ROOT.glob('src/**/*.test.ts*'), r"(?:\.\./)+(backend/[^'?]+)")
        shared |= named(ROOT.glob('backend/api/VocadbRecommender.Tests/*.cs'),
                        r'"((?:src|public|functions)", "[^)]+)"')
        shared |= named([ROOT / 'scripts/test-deployment-topology.mjs'], r"read\('((?:src|public|functions)/[^']+)'")
        self.assertEqual(shared, scope.SHARED_FILES)

    def test_mixed_changes_need_everything_their_files_need(self):
        self.assertEqual(scope.classify(['docs/guide.md', 'src/main.tsx']), 'web')
        self.assertEqual(scope.classify(['src/a.test.ts', 'src/a.ts', 'backend/api/A/B.cs']), 'web+tests+api')
        self.assertEqual(scope.classify(['src/a.ts', 'scripts/deploy.sh']), 'operations')
        self.assertEqual(scope.classify(['src/a.ts', 'scripts/deploy.sh', 'unknown']), 'full')

    def test_what_each_kind_runs(self):
        for mode, needed in [('docs', ()), ('tests', ('build', 'web')), ('web', ('build', 'web', 'release')),
                             ('api', ('runtime',)), ('tests+api', ('build', 'web', 'runtime')),
                             ('operations', ('build', 'web', 'runtime', 'operations', 'release')),
                             ('full', ('build', 'web', 'runtime', 'operations', 'dependencies', 'release'))]:
            with self.subTest(mode=mode), patch.object(scope, 'inspect_event', return_value=(mode, 'reason')):
                self.assertEqual(scope.plan(ROOT, 'pull_request', {}, None)[0], outputs(*needed, mode=mode))
                # An unanswered question to GitHub is not a pass.
                with patch.object(scope, 'tree_tested', return_value=False):
                    self.assertEqual(scope.plan(ROOT, 'push', {}, None)[0], outputs(*needed, mode=mode))
                with patch.object(scope, 'tree_tested', return_value=True):
                    release = ('build', 'release') if 'release' in needed else ()
                    self.assertEqual(scope.plan(ROOT, 'push', {}, None)[0], outputs(*release, mode=mode))
                    self.assertEqual(scope.plan(ROOT, 'workflow_dispatch', {}, None)[0], outputs(*needed, mode=mode))

    def test_only_an_answer_from_github_counts_as_passed(self):
        with patch.dict(os.environ, {'GITHUB_REPOSITORY': 'owner/name'}):
            for answer, passed in [(b'1\n', True), (b'0\n', False), (b'', False)]:
                with patch.object(scope.subprocess, 'check_output', return_value=answer):
                    self.assertIs(scope.ci_passed('1' * 40), passed)
            for error in (OSError('no gh'), subprocess.TimeoutExpired('gh', 60), subprocess.CalledProcessError(1, 'gh')):
                with patch.object(scope.subprocess, 'check_output', side_effect=error):
                    self.assertFalse(scope.ci_passed('1' * 40))

    def test_manual_and_weekly_runs_do_every_test(self):
        for event_name in ('workflow_dispatch', 'schedule'):
            self.assertEqual(scope.inspect_event(ROOT, event_name, {}, None)[0], 'operations')

    def test_invalid_event_and_unavailable_history_are_full(self):
        for event_name, event, head in [('pull_request_target', {}, None),
                                       ('push', {}, '1' * 40),
                                       ('push', {'before': '0' * 40, 'after': '1' * 40}, '1' * 40),
                                       ('push', {'before': '2' * 40, 'after': '1' * 40}, '3' * 40)]:
            self.assertEqual(scope.inspect_push(ROOT, event_name, event, head)[0], 'full')
        with patch.object(scope, 'git', side_effect=OSError('unavailable')):
            self.assertEqual(scope.inspect_push(ROOT, 'push', {'before': '2' * 40, 'after': '1' * 40}, '1' * 40)[0], 'full')

    def test_cli_invalid_event_outputs_full(self):
        with tempfile.TemporaryDirectory() as directory:
            event, output = Path(directory) / 'event.json', Path(directory) / 'output'
            event.write_text('[]', encoding='utf-8')
            subprocess.run([sys.executable, '-B', str(ROOT / 'scripts/classify-ci-changes.py'),
                            '--event-path', str(event), '--github-output', str(output)], check=True,
                           stdout=subprocess.PIPE)
            self.assertEqual(dict(line.split('=') for line in output.read_text().splitlines()),
                             outputs('build', 'web', 'runtime', 'operations', 'dependencies', 'release', mode='full'))


class GitScopeTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.repo = Path(self.directory.name)
        self.git('init', '-b', 'main')
        self.git('config', 'user.email', 'ci-scope@example.invalid')
        self.git('config', 'user.name', 'CI scope test')
        self.before = self.commit('README.md', 'base')
        self.failed = set()
        patcher = patch.object(scope, 'ci_passed', side_effect=lambda commit: commit not in self.failed)
        patcher.start()
        self.addCleanup(patcher.stop)

    def git(self, *args):
        return scope.git(self.repo, *args).decode().strip()

    def commit(self, path, value):
        target = self.repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(value, encoding='utf-8')
        self.git('add', '--all')
        self.git('commit', '-m', 'fixture')
        return self.git('rev-parse', 'HEAD')

    def mode(self, before=None):
        head = self.git('rev-parse', 'HEAD')
        return scope.inspect_push(self.repo, 'push', {'before': before or self.before, 'after': head}, head)[0]

    def test_all_commits_in_a_push_are_considered(self):
        self.commit('backend/api/A/code.cs', 'runtime change')
        self.commit('src/app.tsx', 'frontend change')
        self.assertEqual(self.mode(), 'web+api')

    def test_no_api_file_limit_and_no_rename_blind_spot(self):
        self.commit('new-build-input', 'original')
        base = self.git('rev-parse', 'HEAD')
        (self.repo / 'src').mkdir()
        self.git('mv', 'new-build-input', 'src/moved.ts')
        for i in range(305):
            (self.repo / f'src/{i:03}.ts').write_text('web', encoding='utf-8')
        self.commit('src/app.tsx', 'web')
        self.assertEqual(self.mode(base), 'full')

    def test_first_push_of_a_repository_with_one_commit_is_full(self):
        self.assertEqual(self.mode('0' * 40), 'full')
        self.failed.add(self.before)
        self.assertEqual(scope.plan(self.repo, 'push', {'before': '0' * 40, 'after': self.before}, self.before)[0],
                         outputs('build', 'web', 'runtime', 'operations', 'dependencies', 'release', mode='full'))

    def merge(self, branch_files, main_files=()):
        """Merge a branch the way GitHub does and return the merged head and the merge commit."""
        self.git('checkout', '-q', '-b', 'pull', self.before)
        for path in branch_files:
            self.commit(path, 'pull request')
        head = self.git('rev-parse', 'HEAD')
        self.git('checkout', '-q', 'main')
        for path in main_files:
            self.commit(path, 'main moved on')
        self.git('merge', '-q', '--no-ff', '-m', 'merge', 'pull')
        return head, self.git('rev-parse', 'HEAD')

    def push_plan(self, merge):
        return scope.plan(self.repo, 'push', {'before': self.git('rev-parse', f'{merge}^1'), 'after': merge}, merge)[0]

    def test_push_with_the_files_of_a_passed_pull_request_only_releases(self):
        head, merge = self.merge(['src/app.tsx', 'backend/api/A/code.cs'])
        self.failed.add(merge)
        self.assertEqual(self.push_plan(merge), outputs('build', 'release', mode='web+api'))
        self.failed.add(head)
        self.assertEqual(self.push_plan(merge), outputs('build', 'web', 'runtime', 'release', mode='web+api'))

    def test_push_with_untested_files_runs_the_tests(self):
        _, merge = self.merge(['src/app.tsx'], main_files=['backend/api/A/code.cs'])
        self.failed.add(merge)
        self.assertEqual(self.push_plan(merge), outputs('build', 'web', 'release', mode='web'))

    def test_same_files_without_the_base_in_the_head_are_not_tested(self):
        # The pull request run may have tested files that main took back later.
        head, _ = self.merge(['src/app.tsx'], main_files=['src/other.ts'])
        base = self.git('rev-parse', 'main^1')
        merge = self.git('commit-tree', f'{head}^{{tree}}', '-p', base, '-p', head, '-m', 'merge')
        self.failed.add(merge)
        self.assertFalse(scope.tree_tested(self.repo, merge))

    def test_change_on_top_of_an_untested_commit_is_full(self):
        head = self.commit('docs/guide.md', 'docs')
        self.assertEqual(self.mode(), 'docs')
        self.failed.add(self.before)
        self.assertEqual(self.mode(), 'operations')
        # The run of the commit before was dropped from the queue: publish it now without new tests.
        self.assertEqual(scope.plan(self.repo, 'push', {'before': self.before, 'after': head}, head)[0],
                         outputs('build', 'release', mode='operations'))
        self.commit('package-lock.json', 'dependency')
        self.assertEqual(self.mode(), 'full')

    def pull_request_merge(self, base_path, pull_path):
        branch = f'feature-{pull_path.replace("/", "-")}'
        self.git('checkout', '-q', '-b', branch, 'main')
        pull_head = self.commit(pull_path, 'pull request change')
        self.git('checkout', '-q', 'main')
        self.commit(base_path, 'base moved on')
        self.git('checkout', '-q', '--detach', 'main')
        self.git('merge', '-q', '--no-ff', '-m', 'test merge', branch)
        return pull_head, self.git('rev-parse', 'HEAD')

    def test_pull_request_scope_ignores_changes_already_on_the_base(self):
        pull_head, merge = self.pull_request_merge('backend/api/code.cs', 'docs/guide.md')
        event = {'pull_request': {'head': {'sha': pull_head}}}
        self.assertEqual(scope.inspect_event(self.repo, 'pull_request', event, merge),
                         ('docs', '1 changed paths in pull request merge diff'))
        pull_head, merge = self.pull_request_merge('docs/other.md', 'src/app.tsx')
        event = {'pull_request': {'head': {'sha': pull_head}}}
        self.assertEqual(scope.inspect_event(self.repo, 'pull_request', event, merge)[0], 'web')
        self.failed.add(self.git('rev-parse', f'{merge}^1'))
        self.assertEqual(scope.inspect_event(self.repo, 'pull_request', event, merge),
                         ('operations', 'the base has no successful CI result'))

    def test_pull_request_without_a_verifiable_merge_commit_is_full(self):
        pull_head, merge = self.pull_request_merge('backend/api/code.cs', 'docs/guide.md')
        ordinary = self.git('rev-parse', 'HEAD^1')
        for event, head in [({}, merge),
                            ({'pull_request': []}, merge),
                            ({'pull_request': {'head': {'sha': 'f' * 40}}}, merge),
                            ({'pull_request': {'head': {'sha': pull_head}}}, None),
                            ({'pull_request': {'head': {'sha': pull_head}}}, ordinary)]:
            with self.subTest(event=event, head=head):
                self.assertEqual(scope.inspect_event(self.repo, 'pull_request', event, head)[0], 'full')
        self.git('checkout', '-q', ordinary)
        self.assertEqual(scope.inspect_event(self.repo, 'pull_request',
                                             {'pull_request': {'head': {'sha': pull_head}}}, ordinary)[0], 'full')

    def test_actual_web_docs_deleted_files_and_divergence(self):
        web = self.commit('src/app.tsx', 'web')
        self.assertEqual(self.mode(), 'web')
        self.commit('docs/guide.md', 'docs')
        self.assertEqual(self.mode(web), 'docs')
        (self.repo / 'src/app.tsx').unlink()
        self.commit('README.md', 'updated')
        self.assertEqual(self.mode(web), 'web')
        self.git('checkout', '-b', 'other', self.before)
        self.commit('src/other.ts', 'branch')
        self.assertEqual(self.mode(web), 'full')


class ResultJobTests(unittest.TestCase):
    """Run the script of the 'CI result' job, the one check that the main branch rule requires."""

    JOBS = {'cloudflare_contract': 'release', 'web_checks': 'web', 'build': 'build', 'browser_tests': 'web',
            'runtime_validation': 'runtime', 'operations': 'operations', 'images': 'operations'}

    @classmethod
    def setUpClass(cls):
        text = (ROOT / '.github/workflows/deploy.yml').read_text(encoding='utf-8')
        job = text.split('\n  ci_result:\n')[1]
        cls.needs = re.search(r'\n    needs: \[([^\]]+)\]', job).group(1).split(', ')
        cls.script = textwrap.dedent(job.split("<<'PY'\n")[1].split('          PY\n')[0])

    def passes(self, results, flags, changes='success'):
        needs = {'changes': {'result': changes, 'outputs': flags},
                 **{name: {'result': result, 'outputs': {}} for name, result in results.items()}}
        return subprocess.run([sys.executable, '-c', self.script], env={**os.environ, 'NEEDS': json.dumps(needs)},
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE).returncode == 0

    def test_every_needed_job_must_pass_and_no_other_may_run(self):
        self.assertEqual(set(self.needs), {'changes', *self.JOBS})
        full = outputs('build', 'web', 'runtime', 'operations', 'dependencies', 'release', mode='full')
        for flags in (full, outputs(mode='docs'), outputs('runtime', mode='api'), outputs('build', 'release', mode='web')):
            good = {name: 'success' if flags[flag] == 'true' else 'skipped' for name, flag in self.JOBS.items()}
            with self.subTest(mode=flags['mode']):
                self.assertTrue(self.passes(good, flags))
                self.assertFalse(self.passes(good, flags, changes='failure'))
        for name in self.JOBS:
            for result in ('failure', 'cancelled', 'skipped'):
                with self.subTest(job=name, result=result):
                    self.assertFalse(self.passes({**dict.fromkeys(self.JOBS, 'success'), name: result}, full))
        self.assertFalse(self.passes(dict.fromkeys(self.JOBS, 'skipped'), {}))


if __name__ == '__main__':
    unittest.main()
