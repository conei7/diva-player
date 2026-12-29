import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  packageRelease,
  parseCompatibilityFlagsJson,
  verifyRelease,
} from './cloudflare-release-artifact.mjs';
import {
  assertLiveMatchesPinned,
  inspectProjectContract,
  matchesReleaseDeployment,
  parsePinnedContract,
  previewDeploymentPageComplete,
  releaseCommitMessage,
  rollbackReachedTarget,
  SENSITIVE_ENVIRONMENT_VARIABLES,
  validatePreviewBaseline,
  validateProjectContract,
  validateRollbackCandidate,
} from './cloudflare-pages-release.mjs';

const scriptsDirectory = fileURLToPath(new URL('.', import.meta.url));
const fixtureRoot = await mkdtemp(join(scriptsDirectory, '.cloudflare-release-test-'));
const projectRoot = join(fixtureRoot, 'project');
const releaseDirectory = join(projectRoot, '.cloudflare-release');
const commit = 'a'.repeat(40);
const workflow = (await readFile(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8'))
  .replaceAll('\r\n', '\n');
const spaFallback = await readFile(new URL('../functions/[[path]].js', import.meta.url), 'utf8');
const productionRoutes = JSON.parse(await readFile(new URL('../public/_routes.json', import.meta.url), 'utf8'));
const compatibilityDate = '2026-08-20';
const compatibilityFlags = ['nodejs_compat'];
const workerSource = 'const worker = { fetch: (request, env) => env.ASSETS.fetch(request) }; export { worker as default };\n';
const githubRunId = '1234567890';
const githubRunAttempt = '2';
const releaseSha256 = 'b'.repeat(64);
const releaseMarker = releaseCommitMessage({ releaseSha256, githubRunId, githubRunAttempt });

function deployment(overrides = {}) {
  return {
    id: '11111111-2222-3333-4444-555555555555',
    environment: 'production',
    url: 'https://11111111.diva-player.pages.dev/',
    created_on: '2026-08-29T00:00:00.000Z',
    modified_on: '2026-08-29T00:01:00.000Z',
    is_skipped: false,
    latest_stage: { status: 'success' },
    deployment_trigger: {
      metadata: {
        branch: 'main',
        commit_hash: commit,
        commit_message: releaseMarker,
      },
    },
    uses_functions: true,
    ...overrides,
  };
}

function environmentConfig() {
  return {
    compatibility_date: compatibilityDate,
    always_use_latest_compatibility_date: false,
    compatibility_flags: compatibilityFlags,
    env_vars: {
      PAGES_PROXY_KEY: { type: 'secret_text', value: '' },
      TUNNEL_SYNC_TOKEN: { type: 'secret_text', value: '' },
      TUNNEL_ORIGIN_PROOF_KEY: { type: 'secret_text', value: '' },
      DIVA_API_ORIGIN_MODE: { type: 'plain_text', value: 'quick' },
    },
    kv_namespaces: {
      TUNNEL_CONFIG: { namespace_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    },
  };
}

function project(overrides = {}) {
  return {
    name: 'diva-player',
    production_branch: 'main',
    source: { config: { production_deployments_enabled: false } },
    deployment_configs: {
      preview: environmentConfig(),
      production: environmentConfig(),
    },
    canonical_deployment: deployment(),
    ...overrides,
  };
}

try {
  // Pull requests never receive the Cloudflare token, and only main deploys.
  const job = name => workflow.slice(workflow.indexOf(`\n  ${name}:\n`)).split(/\n(?=  [a-z_-]+:\n)/)[1];
  const contractSteps = job('cloudflare_contract').split('\n      - ').slice(1);
  const secretSteps = contractSteps.filter(step => step.includes('secrets.'));
  assert.equal(secretSteps.length, 2);
  for (const step of secretSteps) {
    assert.match(step, /\n        if: github\.event_name != 'pull_request'\n/, `pull requests must not receive Cloudflare secrets: ${step.split('\n')[0]}`);
  }
  assert.doesNotMatch(workflow, /pull_request_target/);
  assert.equal(
    workflow.match(/secrets\.CLOUDFLARE_API_TOKEN/g).length,
    2 + job('deploy-cloudflare').match(/secrets\.CLOUDFLARE_API_TOKEN/g).length,
  );
  assert.match(job('deploy-cloudflare'), /\n    if: github\.ref == 'refs\/heads\/main' && [^|\n]*needs\.ci_result\.result == 'success'\n/);
  const pinnedContract = parsePinnedContract(await readFile(new URL('../cloudflare-pages-contract.json', import.meta.url), 'utf8'));
  assert.match(pinnedContract.compatibilityDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(
    parsePinnedContract('{"project":"diva-player","compatibilityDate":"2026-07-12","compatibilityFlags":["nodejs_compat","b_flag"]}'),
    { compatibilityDate: '2026-07-12', compatibilityFlags: ['b_flag', 'nodejs_compat'] },
  );
  for (const [text, message] of [
    ['not json', /not valid JSON/],
    ['[]', /JSON object/],
    ['{"project":"diva-player","compatibilityDate":"2026-07-12"}', /exactly project/],
    ['{"project":"diva-player","compatibilityDate":"2026-07-12","compatibilityFlags":[],"extra":1}', /exactly project/],
    ['{"project":"other","compatibilityDate":"2026-07-12","compatibilityFlags":[]}', /for other/],
    ['{"project":"diva-player","compatibilityDate":"2026-02-30","compatibilityFlags":[]}', /compatibility date is invalid/],
    ['{"project":"diva-player","compatibilityDate":"2026-07-12","compatibilityFlags":"nodejs_compat"}', /must be an array/],
    ['{"project":"diva-player","compatibilityDate":"2026-07-12","compatibilityFlags":["a","a"]}', /duplicate/],
  ]) assert.throws(() => parsePinnedContract(text), message);
  const pinned = { compatibilityDate: '2026-07-12', compatibilityFlags: [] };
  assert.doesNotThrow(() => assertLiveMatchesPinned({ compatibilityDate: '2026-07-12', compatibilityFlags: [] }, pinned));
  assert.throws(() => assertLiveMatchesPinned({ compatibilityDate: '2026-08-01', compatibilityFlags: [] }, pinned), /differ from the pinned contract/);
  assert.throws(() => assertLiveMatchesPinned({ compatibilityDate: '2026-07-12', compatibilityFlags: ['nodejs_compat'] }, pinned), /differ from the pinned contract/);
  const releaseScript = await readFile(new URL('./cloudflare-pages-release.mjs', import.meta.url), 'utf8');
  assert.match(releaseScript, /canonical\.id === target\.id/);
  assert.match(releaseScript, /rollbackResponse[\s\S]*rollbackReachedTarget\(rollbackResponse, target\)/);
  assert.match(spaFallback, /env\.ASSETS\.fetch/);
  assert.deepEqual(SENSITIVE_ENVIRONMENT_VARIABLES, [
    'PAGES_PROXY_KEY',
    'TUNNEL_SYNC_TOKEN',
    'TUNNEL_ORIGIN_PROOF_KEY',
    'CF_ACCESS_CLIENT_SECRET',
  ]);
  for (const route of ['/backend-api/*', '/tunnel-admin/update', '/watch', '/playing', '/knowledge-map', '/sound-map']) {
    assert.ok(productionRoutes.include.includes(route), `production _routes.json must include ${route}`);
  }

  await mkdir(join(projectRoot, 'dist', 'assets'), { recursive: true });
  await mkdir(join(projectRoot, '.cloudflare-functions-build'), { recursive: true });
  await writeFile(join(projectRoot, 'package.json'), JSON.stringify({ devDependencies: { wrangler: '4.120.0' } }));
  await writeFile(join(projectRoot, 'dist', 'index.html'), '<main>DIVA</main>\n');
  await writeFile(join(projectRoot, 'dist', 'assets', 'app.js'), 'console.log("DIVA");\n');
  await writeFile(join(projectRoot, 'dist', '_routes.json'), JSON.stringify({
    version: 1,
    include: ['/backend-api/*', '/tunnel-admin/update', '/watch', '/playing', '/knowledge-map', '/sound-map'],
    exclude: [],
  }));
  await writeFile(join(projectRoot, '.cloudflare-functions-build', 'index.js'), workerSource);
  await writeFile(join(projectRoot, '.cloudflare-functions-build', 'metadata.json'), JSON.stringify({
    schemaVersion: 1,
    compatibilityDate,
    compatibilityFlags,
    workerSha256: createHash('sha256').update(workerSource).digest('hex'),
  }));

  const manifest = await packageRelease({
    projectRoot,
    outputDirectory: releaseDirectory,
    gitCommit: commit,
    githubRunId: '123',
    githubRunAttempt: '2',
    generatedAt: '2026-08-29T00:00:00.000Z',
  });
  assert.equal(manifest.gitCommit, commit);
  assert.equal(manifest.files.length, 4);
  assert.ok(manifest.files.some(file => file.path === 'dist/_worker.js'));
  assert.ok(manifest.files.every(file => !file.path.startsWith('functions/')));
  assert.match(manifest.payloadSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(manifest.pagesFunctions, {
    compatibilityDate,
    compatibilityFlags,
    workerSha256: createHash('sha256').update(workerSource).digest('hex'),
  });
  assert.deepEqual((await verifyRelease({
    releaseDirectory,
    expectedCommit: commit,
    expectedCompatibilityDate: compatibilityDate,
    expectedCompatibilityFlags: compatibilityFlags,
  })).files, manifest.files);
  await assert.rejects(
    verifyRelease({
      releaseDirectory,
      expectedCommit: commit,
      expectedCompatibilityDate: '2026-08-19',
    }),
    /release compatibility date mismatch/,
  );

  await writeFile(join(releaseDirectory, 'payload', 'dist', 'index.html'), '<main>tampered</main>\n');
  await assert.rejects(
    verifyRelease({ releaseDirectory, expectedCommit: commit }),
    /release payload hash mismatch/,
  );
  await writeFile(join(releaseDirectory, 'payload', 'dist', 'index.html'), '<main>DIVA</main>\n');
  await writeFile(join(releaseDirectory, 'payload', 'unexpected.txt'), 'unexpected\n');
  await assert.rejects(
    verifyRelease({ releaseDirectory, expectedCommit: commit }),
    /release payload hash mismatch/,
  );

  const storedManifest = JSON.parse(await readFile(join(releaseDirectory, 'manifest.json'), 'utf8'));
  storedManifest.files[0].path = '../escape';
  await writeFile(join(releaseDirectory, 'manifest.json'), `${JSON.stringify(storedManifest)}\n`);
  await assert.rejects(
    verifyRelease({ releaseDirectory, expectedCommit: commit }),
    /unsafe path/,
  );

  assert.equal(validateProjectContract(project()).id, deployment().id);
  assert.deepEqual(inspectProjectContract(project()), {
    canonical: project().canonical_deployment,
    compatibilityDate,
    compatibilityFlags,
  });
  assert.deepEqual(parseCompatibilityFlagsJson('["nodejs_compat"]'), compatibilityFlags);
  assert.throws(() => parseCompatibilityFlagsJson('["nodejs_compat","nodejs_compat"]'), /duplicate flag/);
  assert.equal(releaseMarker, `artifact-sha256:${releaseSha256};github-run-id:${githubRunId};github-run-attempt:${githubRunAttempt}`);
  assert.throws(
    () => releaseCommitMessage({ releaseSha256, githubRunId: '0', githubRunAttempt }),
    /GitHub run ID is invalid/,
  );
  assert.throws(
    () => validateProjectContract(project({ source: { config: { production_deployments_enabled: true } } })),
    /automatic production branch deployments must be disabled/,
  );
  const mismatchedPreview = environmentConfig();
  mismatchedPreview.kv_namespaces.TUNNEL_CONFIG.namespace_id = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  assert.throws(
    () => validateProjectContract(project({
      deployment_configs: { production: environmentConfig(), preview: mismatchedPreview },
    })),
    /same TUNNEL_CONFIG namespace/,
  );
  const latestCompatibilityPreview = environmentConfig();
  latestCompatibilityPreview.always_use_latest_compatibility_date = true;
  assert.throws(
    () => validateProjectContract(project({
      deployment_configs: { production: environmentConfig(), preview: latestCompatibilityPreview },
    })),
    /latest compatibility date overrides must be disabled/,
  );
  const mismatchedCompatibilityPreview = environmentConfig();
  mismatchedCompatibilityPreview.compatibility_date = '2026-08-19';
  assert.throws(
    () => validateProjectContract(project({
      deployment_configs: { production: environmentConfig(), preview: mismatchedCompatibilityPreview },
    })),
    /compatibility dates must match/,
  );
  const missingPreviewSecret = environmentConfig();
  delete missingPreviewSecret.env_vars.PAGES_PROXY_KEY;
  assert.throws(
    () => validateProjectContract(project({
      deployment_configs: { production: environmentConfig(), preview: missingPreviewSecret },
    })),
    /preview PAGES_PROXY_KEY is missing/,
  );
  for (const sensitiveName of SENSITIVE_ENVIRONMENT_VARIABLES.slice(0, 3)) {
    for (const environment of ['production', 'preview']) {
      const production = environmentConfig();
      const preview = environmentConfig();
      const config = environment === 'production' ? production : preview;
      config.env_vars[sensitiveName] = { type: 'plain_text', value: 'must-not-be-plain' };
      assert.throws(
        () => validateProjectContract(project({ deployment_configs: { production, preview } })),
        new RegExp(`${environment} ${sensitiveName} must be secret_text`),
      );
    }
  }
  assert.equal(validateProjectContract(project()).id, deployment().id);

  const quickProductionWithAccess = environmentConfig();
  const quickPreviewWithAccess = environmentConfig();
  quickProductionWithAccess.env_vars.CF_ACCESS_CLIENT_SECRET = { type: 'secret_text', value: '' };
  quickPreviewWithAccess.env_vars.CF_ACCESS_CLIENT_SECRET = { type: 'secret_text', value: '' };
  assert.equal(validateProjectContract(project({
    deployment_configs: { production: quickProductionWithAccess, preview: quickPreviewWithAccess },
  })).id, deployment().id);

  quickProductionWithAccess.env_vars.CF_ACCESS_CLIENT_SECRET = { type: 'plain_text', value: 'unsafe' };
  quickPreviewWithAccess.env_vars.CF_ACCESS_CLIENT_SECRET = { type: 'plain_text', value: 'unsafe' };
  assert.throws(
    () => validateProjectContract(project({
      deployment_configs: { production: quickProductionWithAccess, preview: quickPreviewWithAccess },
    })),
    /production CF_ACCESS_CLIENT_SECRET must be secret_text/,
  );

  for (const environment of ['production', 'preview']) {
    const production = environmentConfig();
    const preview = environmentConfig();
    const config = environment === 'production' ? production : preview;
    config.env_vars.CF_ACCESS_CLIENT_SECRET = { type: 'secret_text', value: '' };
    assert.throws(
      () => validateProjectContract(project({ deployment_configs: { production, preview } })),
      /environment variable name sets must match exactly/,
    );
  }

  const previewOnlyVariable = environmentConfig();
  previewOnlyVariable.env_vars.PREVIEW_ONLY_BEHAVIOR = { type: 'plain_text', value: 'unsafe-drift' };
  assert.throws(
    () => validateProjectContract(project({
      deployment_configs: { production: environmentConfig(), preview: previewOnlyVariable },
    })),
    /environment variable name sets must match exactly/,
  );

  const priorPreviewId = '22222222-3333-4444-5555-666666666666';
  assert.deepEqual(validatePreviewBaseline({
    schemaVersion: 1,
    project: 'diva-player',
    branch: 'release-candidate',
    deploymentIds: [priorPreviewId],
  }, 'release-candidate'), [priorPreviewId]);
  assert.throws(
    () => validatePreviewBaseline({
      schemaVersion: 1,
      project: 'diva-player',
      branch: 'release-candidate',
      deploymentIds: [priorPreviewId, priorPreviewId],
    }, 'release-candidate'),
    /duplicate IDs/,
  );

  const fullPreviewPage = Array.from({ length: 20 }, () => ({}));
  assert.equal(previewDeploymentPageComplete(
    fullPreviewPage,
    { page: 1, per_page: 20, total_pages: 2 },
    1,
  ), false);
  assert.equal(previewDeploymentPageComplete(
    fullPreviewPage,
    { page: 2, per_page: 20, total_pages: 2 },
    2,
  ), true);
  assert.equal(previewDeploymentPageComplete([{}], null, 1), true);
  assert.throws(
    () => previewDeploymentPageComplete(
      fullPreviewPage,
      { page: 1, per_page: 100, total_pages: 1 },
      1,
    ),
    /pagination size is invalid/,
  );
  assert.throws(
    () => previewDeploymentPageComplete(
      fullPreviewPage,
      { page: 2, per_page: 20, total_pages: 2 },
      1,
    ),
    /pagination page is invalid/,
  );

  assert.equal(matchesReleaseDeployment(deployment(), {
    environment: 'production',
    branch: 'main',
    commitHash: commit,
    commitMessage: releaseMarker,
    excludedId: 'different-deployment',
  }), true);
  assert.equal(matchesReleaseDeployment(deployment(), {
    environment: 'production',
    branch: 'main',
    commitHash: commit,
    commitMessage: releaseCommitMessage({
      releaseSha256,
      githubRunId,
      githubRunAttempt: '1',
    }),
  }), false);
  assert.equal(matchesReleaseDeployment(deployment({ uses_functions: false }), {
    environment: 'production',
    branch: 'main',
    commitHash: commit,
    commitMessage: releaseMarker,
  }), false);
  assert.equal(matchesReleaseDeployment(deployment(), {
    environment: 'production',
    branch: 'main',
    commitHash: commit,
    commitMessage: releaseMarker,
    excludedIds: [deployment().id],
  }), false);

  const rollbackTarget = {
    id: deployment().id,
    url: deployment().url,
    commitHash: commit,
  };
  assert.equal(validateRollbackCandidate(rollbackTarget, deployment()).id, rollbackTarget.id);
  assert.equal(rollbackReachedTarget(deployment(), rollbackTarget), true);
  assert.equal(rollbackReachedTarget(deployment({ id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }), rollbackTarget), false);
  assert.throws(
    () => validateRollbackCandidate(rollbackTarget, deployment({ environment: 'preview' })),
    /expected a production deployment/,
  );
  assert.throws(
    () => validateRollbackCandidate({ ...rollbackTarget, commitHash: 'f'.repeat(40) }, deployment()),
    /no longer matches/,
  );

  console.log('PASS Cloudflare Pages release artifact and promotion contracts');
} finally {
  await rm(fixtureRoot, { recursive: true, force: true });
}
