#!/usr/bin/env python3
import importlib.util
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('ci_scope', ROOT / 'scripts/classify-ci-changes.py')
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)


class ScopeTests(unittest.TestCase):
    def test_only_known_frontend_inputs_skip_runtime(self):
        for path in ['src/pages/WatchPage.tsx', 'src/index.css',
                     'public/icon.svg', 'functions/backend-api/[[path]].ts', *scope.WEB_FILES]:
            with self.subTest(path=path):
                self.assertEqual(scope.classify([path, 'README.md']), 'web')

    def test_shared_unknown_and_operational_changes_run_everything(self):
        for path in ['package.json', 'package-lock.json', 'Dockerfile.web', '.dockerignore',
                     'backend/api/main.cs', 'backend/database/migrations/001.sql', 'vendor/alpine/a.apk',
                     '.github/workflows/deploy.yml', 'scripts/classify-ci-changes.py',
                     'scripts/test-rolling-deployment.mjs', 'NuGet.Config', 'new-build-input',
                     'docs/tool.py', '../src/x.ts', '/src/x.ts', 'src\\x.ts', 'src//x.ts']:
            with self.subTest(path=path):
                self.assertEqual(scope.classify(['src/index.css', path]), 'full')
        self.assertEqual(scope.classify([]), 'full')

    def test_test_only_validates_without_runtime_or_release(self):
        for path in [*scope.WEB_TEST_FILES, 'src/stores/playerStore.test.ts', 'src/component.test.tsx']:
            with self.subTest(path=path):
                self.assertEqual(scope.classify([path, 'README.md']), 'tests')
                self.assertEqual(scope.classify([path, 'src/main.tsx']), 'web')
                self.assertEqual(scope.classify([path, 'package-lock.json']), 'full')

    def test_documentation_only_and_mixed_changes(self):
        self.assertEqual(scope.classify(['README.md', 'docs/guide.md', 'docs/screen.png']), 'docs')
        self.assertEqual(scope.classify(['docs/guide.md', 'src/main.tsx']), 'web')

    def test_manual_invalid_event_and_unavailable_history_are_full(self):
        for event_name, event, head in [('workflow_dispatch', {}, None),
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
            subprocess.run([os.sys.executable, '-B', str(ROOT / 'scripts/classify-ci-changes.py'),
                            '--event-path', str(event), '--github-output', str(output)], check=True,
                           stdout=subprocess.PIPE)
            self.assertEqual(dict(line.split('=') for line in output.read_text().splitlines()),
                             {'mode': 'full', 'web': 'true', 'runtime': 'true', 'release': 'true'})


class GitScopeTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.repo = Path(self.directory.name)
        self.git('init', '-b', 'main')
        self.git('config', 'user.email', 'ci-scope@example.invalid')
        self.git('config', 'user.name', 'CI scope test')
        self.before = self.commit('README.md', 'base')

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
        self.commit('backend/api/code.cs', 'runtime change')
        self.commit('src/app.tsx', 'frontend change')
        self.assertEqual(self.mode(), 'full')

    def test_no_api_file_limit_and_no_rename_blind_spot(self):
        self.commit('backend/api/code.cs', 'original')
        base = self.git('rev-parse', 'HEAD')
        (self.repo / 'src').mkdir()
        self.git('mv', 'backend/api/code.cs', 'src/moved.ts')
        for i in range(305):
            (self.repo / f'src/{i:03}.ts').write_text('web', encoding='utf-8')
        self.commit('src/app.tsx', 'web')
        self.assertEqual(self.mode(base), 'full')

    def test_first_push_of_a_repository_with_one_commit_is_full(self):
        self.assertEqual(self.mode('0' * 40), 'full')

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


class WorkflowTests(unittest.TestCase):
    def test_scope_is_a_required_gate_and_security_checks_remain(self):
        text = (ROOT / '.github/workflows/deploy.yml').read_text(encoding='utf-8')
        self.assertIn('fetch-depth: 0', text.split('  cloudflare_contract:')[0])
        self.assertIn('python3 -B scripts/test-ci-change-scope.py', text)
        self.assertIn('python3 -B scripts/classify-ci-changes.py', text)
        self.assertIn("needs.changes.outputs.runtime == 'true'", text)
        self.assertEqual(text.count("needs.changes.outputs.web == 'true'"), 1)
        self.assertIn('needs: [changes, cloudflare_contract]', text)
        self.assertIn('needs: [changes, cloudflare_contract, build]', text)
        self.assertIn("needs.changes.outputs.release == 'false' || needs.cloudflare_contract.result == 'success'", text)
        for name in ['Build exact Cloudflare release once', 'Package Cloudflare release with provenance', 'Save exact Cloudflare release artifact']:
            self.assertIn(f"- name: {name}\n        if: needs.changes.outputs.release == 'true'", text)
        for gate in ['Attest exact deployable image vulnerability scans', '--severity HIGH,CRITICAL',
                     'Verify preview root, ready, health, and origin headers',
                     'Verify production or perform one bounded rollback']:
            self.assertIn(gate, text)

    def test_pull_requests_run_every_check_but_never_deploy(self):
        text = (ROOT / '.github/workflows/deploy.yml').read_text(encoding='utf-8')
        triggers = text.split('\npermissions:')[0]
        self.assertIn('  pull_request:\n    branches: [ main ]\n', triggers)
        self.assertNotIn('pull_request_target', text)
        self.assertIn("format('deploy-pr-{0}', github.event.pull_request.number) || 'cloudflare-pages' }}", text)
        self.assertIn("cancel-in-progress: ${{ github.event_name == 'pull_request' }}", text)
        conditions = dict(re.findall(r'\n  ([a-z_-]+):\n(?:    #[^\n]*\n|    name: [^\n]*\n)*    if: ([^\n]*)', text))
        self.assertEqual(set(conditions), {'changes', 'cloudflare_contract', 'runtime_validation', 'build',
                                           'deploy-cloudflare', 'ci_result'})
        checks = "github.ref == 'refs/heads/main' || github.event_name == 'pull_request'"
        for job in ['changes', 'cloudflare_contract', 'runtime_validation', 'build', 'ci_result']:
            self.assertIn(checks, conditions[job])
        self.assertTrue(conditions['deploy-cloudflare'].startswith("github.ref == 'refs/heads/main' && "))
        self.assertNotIn('pull_request', conditions['deploy-cloudflare'])
        result = text.split('\n  ci_result:\n')[1]
        self.assertIn('name: CI result', result)
        self.assertIn('needs: [changes, cloudflare_contract, runtime_validation, build]', result)
        self.assertTrue(conditions['ci_result'].startswith('always() && '))
        for scope_check in ['require cloudflare_contract "$CONTRACT_RESULT" "$RELEASE_SCOPE"',
                            'require runtime_validation "$RUNTIME_RESULT" "$RUNTIME_SCOPE"',
                            'require build "$BUILD_RESULT" "$WEB_SCOPE"']:
            self.assertIn(scope_check, result)
        health = (ROOT / '.github/workflows/public-dr-health.yml').read_text(encoding='utf-8')
        self.assertIn("github.event.workflow_run.event != 'pull_request'", health)


if __name__ == '__main__':
    unittest.main()
